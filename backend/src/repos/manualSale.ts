import { z } from "zod";
import { db } from "../db";
import { hashPassword } from "../lib/auth";
import { notFound } from "../lib/errors";
import { brl } from "../lib/bot";
import { randomToken } from "../lib/text";
import type { AuthUser } from "../lib/types";
import { createOrder, getOrder, type Address } from "./checkout";
import { formatPhone, messageOrderCustomer, normalizePhone, notifyOrderStatus } from "./conversations";
import { transitionOrder } from "./inventory";
import { chargeOrder } from "./payments";

// Venda registrada pela equipe no painel (balcão, telefone, feira, atacado por e-mail).
// O pedido nasce com origem "painel" e segue o mesmo caminho dos outros: reserva o estoque,
// baixa na expedição e aparece em Pedidos e no Dashboard.

export const PAYMENT_METHODS = ["dinheiro", "pix", "cartao_credito", "cartao_debito", "transferencia", "boleto"] as const;
export const PAYMENT_LABEL: Record<(typeof PAYMENT_METHODS)[number], string> = {
  dinheiro: "dinheiro", pix: "Pix", cartao_credito: "cartão de crédito", cartao_debito: "cartão de débito",
  transferencia: "transferência", boleto: "boleto",
};

const addressSchema = z.object({
  recipient: z.string().trim().min(2).max(120),
  street: z.string().trim().min(2).max(160),
  number: z.string().trim().min(1).max(20),
  complement: z.string().trim().max(80).optional(),
  district: z.string().trim().min(2).max(80),
  city: z.string().trim().min(2).max(80),
  state: z.string().trim().length(2),
});

export const manualSaleSchema = z.object({
  customer: z.union([
    z.object({ userId: z.number().int().positive() }),
    z.object({
      name: z.string().trim().min(2, "Informe o nome do cliente").max(120),
      phone: z.string().trim().max(30).optional(),
      email: z.email("E-mail inválido").optional(),
    }),
  ]),
  items: z.array(z.object({
    productId: z.number().int().positive(),
    mode: z.enum(["unit", "box"]),
    quantity: z.number().int().min(1).max(10_000),
  })).min(1, "Adicione pelo menos um produto"),
  discountCents: z.number().int().min(0).default(0),
  fulfillment: z.discriminatedUnion("type", [
    z.object({ type: z.literal("pickup"), handedOver: z.boolean().default(false) }),
    z.object({ type: z.literal("delivery"), cep: z.string().regex(/^\d{5}-?\d{3}$/, "CEP inválido"), address: addressSchema }),
  ]),
  payment: z.discriminatedUnion("type", [
    z.object({ type: z.literal("paid"), method: z.enum(PAYMENT_METHODS) }),
    z.object({ type: z.literal("charge") }),
    z.object({ type: z.literal("later") }),
  ]),
  notes: z.string().trim().max(500).optional(),
  notifyCustomer: z.boolean().default(false),
}).superRefine((v, ctx) => {
  // Entregue na hora só faz sentido na retirada já paga: a baixa do estoque acontece no ato.
  if (v.fulfillment.type === "pickup" && v.fulfillment.handedOver && v.payment.type !== "paid") {
    ctx.addIssue({ code: "custom", path: ["fulfillment", "handedOver"], message: "Para marcar como entregue na hora, registre o pagamento como já feito" });
  }
});
export type ManualSaleInput = z.infer<typeof manualSaleSchema>;

// Endereço gravado no pedido de retirada (o pedido sempre guarda um endereço).
export function pickupAddress(recipient: string): Address {
  return { recipient, street: "Retirada no local", number: "s/n", district: "—", city: "—", state: "MG" };
}

// Clientes para o seletor da venda: busca por nome, e-mail ou telefone.
export async function searchCustomers(q: string) {
  const term = q.trim().toLowerCase();
  const digits = term.replace(/\D/g, "");
  const rows = await db()`
    select u.id, u.name, u.phone, u.role, b.trade_name as "tradeName",
           case when u.email like '%@clientes.encantos' then null else u.email end as email,
           (select count(*)::int from orders o where o.user_id = u.id and o.status <> 'cancelled') as orders,
           exists (select 1 from wa_contacts c where c.user_id = u.id) as "hasWhatsApp"
    from users u left join business_accounts b on b.user_id = u.id
    where u.role in ('customer', 'business')
      and (${term} = '' or lower(u.name) like ${"%" + term + "%"} or lower(u.email) like ${"%" + term + "%"}
           or lower(coalesce(b.trade_name, '')) like ${"%" + term + "%"}
           or (${digits} <> '' and length(${digits}) >= 4 and coalesce(u.phone, '') like ${"%" + digits + "%"}))
    order by orders desc, u.name limit 8`;
  return rows.map((r: any) => ({ ...r, phoneLabel: r.phone ? formatPhone(r.phone) : null }));
}

// Cliente existente ou cadastro rápido. Telefone ou e-mail já cadastrados reaproveitam o cliente.
async function resolveCustomer(input: ManualSaleInput["customer"], hasBoxes: boolean): Promise<AuthUser> {
  let user: AuthUser | undefined;
  if ("userId" in input) {
    [user] = await db()`select id, name, email, role from users where id = ${input.userId} and role in ('customer', 'business')`;
    if (!user) throw notFound("Cliente");
  } else {
    const phone = input.phone ? normalizePhone(input.phone) : null;
    const email = input.email?.toLowerCase() ?? null;
    [user] = await db()`
      select id, name, email, role from users
      where role in ('customer', 'business') and ((${email}::text is not null and email = ${email}) or (${phone}::text is not null and phone = ${phone}))
      order by (email = ${email}) desc nulls last limit 1`;
    if (!user) {
      // Sem e-mail, o cliente ganha um endereço interno (não recebe nada nele) e entra com senha aleatória.
      const loginEmail = email ?? `painel+${phone ?? randomToken(6)}@clientes.encantos`;
      [user] = await db()`
        insert into users (name, email, password_hash, phone, role)
        values (${input.name}, ${loginEmail}, ${await hashPassword(randomToken(24))}, ${phone}, ${hasBoxes ? "business" : "customer"})
        returning id, name, email, role`;
      if (phone) await db()`update wa_contacts set user_id = ${user!.id} where phone = ${phone} and user_id is null`;
    }
  }
  if (hasBoxes && user!.role === "customer") {
    await db()`update users set role = 'business' where id = ${user!.id}`;
    user = { ...user!, role: "business" };
  }
  return user!;
}

export async function createManualSale(agent: AuthUser, input: ManualSaleInput) {
  const hasBoxes = input.items.some((i) => i.mode === "box");
  const user = await resolveCustomer(input.customer, hasBoxes);
  const f = input.fulfillment;
  const payWord = input.payment.type === "paid" ? `pago em ${PAYMENT_LABEL[input.payment.method]}` : input.payment.type === "charge" ? "cobrança Pix gerada" : "pagamento a combinar";

  const order = await createOrder({
    user,
    items: input.items,
    cep: f.type === "delivery" ? f.cep.replace(/\D/g, "") : "",
    address: f.type === "delivery" ? f.address : pickupAddress(user.name),
    notes: input.notes,
    source: "painel",
    discountCents: input.discountCents,
    allowBoxes: true,
    pickup: f.type === "pickup",
    firstEvent: `Venda registrada no painel por ${agent.name} (${f.type === "pickup" ? "retirada no local" : "entrega"}, ${payWord}).`,
  });

  const warnings: string[] = [];
  let payment: { pixCode: string | null; paymentUrl: string | null; expiresAt: string } | null = null;

  if (input.payment.type === "paid") {
    await transitionOrder(order.code, "confirmed", { message: `Pago no ato em ${PAYMENT_LABEL[input.payment.method]}. Registrado por ${agent.name}.`, userId: agent.id });
    if (f.type === "pickup" && f.handedOver) {
      // Balcão: o cliente já levou. A expedição baixa o estoque pelos lotes que vencem primeiro.
      await transitionOrder(order.code, "preparing", { message: "Separado no balcão.", userId: agent.id });
      await transitionOrder(order.code, "in_transit", { message: "Entregue ao cliente no balcão.", userId: agent.id, force: true });
      await transitionOrder(order.code, "delivered", { message: `Retirado pelo cliente. Venda feita por ${agent.name}.`, userId: agent.id });
    }
  } else if (input.payment.type === "charge") {
    try {
      const charged = await chargeOrder(order.id);
      payment = { pixCode: charged.payment.pix_code ?? null, paymentUrl: charged.payment.payment_url ?? null, expiresAt: String(charged.payment.expires_at) };
      if (input.notifyCustomer) for (const m of charged.messages) await messageOrderCustomer(order.id, m);
    } catch (e) {
      warnings.push(`A cobrança não foi gerada: ${e instanceof Error ? e.message : "erro desconhecido"}. Use "Reenviar pagamento" no pedido.`);
    }
  }

  let notified = false;
  if (input.notifyCustomer) {
    const lines = (order.items as any[]).map((i) => `• ${i.quantity}${i.mode === "box" ? " cx" : "×"} ${i.productName} — ${brl(i.totalCents)}`).join("\n");
    notified = await messageOrderCustomer(order.id, {
      body: `🧀 *Pedido ${order.code} registrado!*\n\n${lines}\n` +
        (order.discountCents ? `Desconto: −${brl(order.discountCents)}\n` : "") +
        (f.type === "pickup" ? "Retirada no local\n" : `Frete: ${order.shippingCents ? brl(order.shippingCents) : "grátis"}\n`) +
        `*Total: ${brl(order.totalCents)}*` +
        (input.payment.type === "paid" ? `\nPagamento recebido (${PAYMENT_LABEL[input.payment.method]}). Obrigado!` : ""),
    });
    if (input.payment.type === "paid" && !(f.type === "pickup" && f.handedOver)) {
      await notifyOrderStatus(order.id, "confirmed", "Obrigado! Seu pedido já segue para a separação na câmara fria. 🧊");
    }
    if (!notified) warnings.push("O cliente não tem conversa no WhatsApp, então não foi avisado.");
  }

  return { order: await getOrder(order.id), payment, notified, warnings };
}
