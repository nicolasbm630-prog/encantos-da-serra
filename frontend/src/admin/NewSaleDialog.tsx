import { useEffect, useMemo, useState } from "react";
import { api, ApiError } from "../api";
import { brl, cepMask } from "../format";
import { Icon } from "../icons";
import { useApi, useDebounced, useStore } from "../store";
import { linePrice, type Line } from "./AttendancePage";
import { Dialog } from "./Dialog";
import { fromCents, toCents, type AdminProduct } from "./types";

// Nova venda feita pela equipe: balcão, telefone, feira ou atacado combinado fora do site.
// O pedido entra com origem "painel" e segue o fluxo normal de Pedidos.

type Customer = { id: number; name: string; email: string | null; phone: string | null; phoneLabel: string | null; role: string; tradeName: string | null; orders: number; hasWhatsApp: boolean };
type Payment = "paid" | "charge" | "later";
type Method = "dinheiro" | "pix" | "cartao_credito" | "cartao_debito" | "transferencia" | "boleto";
type SaleResult = { order: { code: string; totalCents: number }; payment: { pixCode: string | null; paymentUrl: string | null } | null; notified: boolean; warnings: string[] };

const METHODS: { id: Method; label: string }[] = [
  { id: "pix", label: "Pix" },
  { id: "dinheiro", label: "Dinheiro" },
  { id: "cartao_debito", label: "Cartão de débito" },
  { id: "cartao_credito", label: "Cartão de crédito" },
  { id: "transferencia", label: "Transferência" },
  { id: "boleto", label: "Boleto" },
];
const EMPTY_ADDRESS = { recipient: "", street: "", number: "", complement: "", district: "", city: "", state: "" };

export function NewSaleDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const { toast } = useStore();
  const products = useApi<{ products: AdminProduct[] }>(open ? "/admin/products" : null);

  // Cliente
  const [custMode, setCustMode] = useState<"search" | "new">("search");
  const [q, setQ] = useState("");
  const term = useDebounced(q.trim(), 250);
  const found = useApi<{ customers: Customer[] }>(open && custMode === "search" ? `/admin/customers?q=${encodeURIComponent(term)}` : null);
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [newCust, setNewCust] = useState({ name: "", phone: "", email: "" });

  // Itens
  const [lines, setLines] = useState<Line[]>([]);
  const [pick, setPick] = useState("");
  const [discount, setDiscount] = useState("");
  const [discountKind, setDiscountKind] = useState<"brl" | "pct">("brl");

  // Entrega e pagamento
  const [fulfillment, setFulfillment] = useState<"pickup" | "delivery">("pickup");
  const [handedOver, setHandedOver] = useState(true);
  const [cep, setCep] = useState("");
  const [a, setA] = useState(EMPTY_ADDRESS);
  const [quote, setQuote] = useState<{ region: string; feeCents: number; freeShippingOverCents: number | null; next: string | null } | { error: string } | null>(null);
  const [payment, setPayment] = useState<Payment>("paid");
  const [method, setMethod] = useState<Method>("pix");
  const [notes, setNotes] = useState("");
  const [notify, setNotify] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<SaleResult | null>(null);

  useEffect(() => {
    if (!open) return;
    setCustMode("search"); setQ(""); setCustomer(null); setNewCust({ name: "", phone: "", email: "" });
    setLines([]); setPick(""); setDiscount(""); setDiscountKind("brl");
    setFulfillment("pickup"); setHandedOver(true); setCep(""); setA(EMPTY_ADDRESS); setQuote(null);
    setPayment("paid"); setMethod("pix"); setNotes(""); setNotify(false); setResult(null);
  }, [open]);

  const customerName = customer ? customer.tradeName ?? customer.name : newCust.name.trim();
  // O destinatário acompanha o cliente até alguém mudar à mão.
  useEffect(() => { setA((v) => (v.recipient && v.recipient !== customerName ? v : { ...v, recipient: customerName })); }, [customerName]);
  useEffect(() => { setNotify(!!customer?.hasWhatsApp); }, [customer]);
  useEffect(() => { if (payment !== "paid") setHandedOver(false); }, [payment]);

  const cepDigits = cep.replace(/\D/g, "");
  useEffect(() => {
    if (fulfillment !== "delivery" || cepDigits.length !== 8) { setQuote(null); return; }
    let alive = true;
    api<any>(`/delivery/cep/${cepDigits}`)
      .then((r) => alive && setQuote({ region: r.region, feeCents: r.feeCents, freeShippingOverCents: r.freeShippingOverCents, next: r.nextDelivery?.date ?? null }))
      .catch((e) => alive && setQuote({ error: e instanceof ApiError ? e.message : "CEP não encontrado" }));
    return () => { alive = false; };
  }, [cepDigits, fulfillment]);

  const byId = useMemo(() => new Map((products.data?.products ?? []).map((p) => [p.id, p])), [products.data]);
  const priced = lines.map((l) => ({ l, p: byId.get(l.productId) })).filter((x): x is { l: Line; p: AdminProduct } => !!x.p).map((x) => ({ ...x, ...linePrice(x.p, x.l) }));
  const subtotal = priced.reduce((s, x) => s + x.total, 0);
  const dRaw = discountKind === "pct" ? Math.round(subtotal * (Number(discount.replace(",", ".")) || 0) / 100) : toCents(discount || "0");
  const discountCents = Number.isFinite(dRaw) ? Math.max(0, Math.min(subtotal, dRaw)) : 0;
  const fee = fulfillment === "delivery" && quote && "region" in quote ? (quote.freeShippingOverCents !== null && subtotal >= quote.freeShippingOverCents ? 0 : quote.feeCents) : 0;
  const total = subtotal - discountCents + fee;
  const overStock = priced.some((x) => x.units > (x.p.availableUnits ?? x.p.stock.units));

  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const addLine = (idStr = pick) => {
    const id = Number(idStr);
    if (!id) return;
    setLines((ls) => (ls.some((l) => l.productId === id && l.mode === "unit") ? ls : [...ls, { productId: id, mode: "unit", quantity: 1 }]));
    setPick("");
  };

  const customerOk = customer ? true : custMode === "new" && newCust.name.trim().length >= 2;
  const deliveryOk = fulfillment === "pickup" || (quote && "region" in quote && a.recipient && a.street && a.number && a.district && a.city && a.state.length === 2);
  const missing = !customerOk ? "Escolha ou cadastre o cliente" : !priced.length ? "Adicione os produtos" : overStock ? "Há item acima do estoque disponível" : !deliveryOk ? "Complete a entrega" : null;

  const submit = async () => {
    setSaving(true);
    try {
      const body = {
        customer: customer ? { userId: customer.id } : { name: newCust.name.trim(), phone: newCust.phone.trim() || undefined, email: newCust.email.trim() || undefined },
        items: lines,
        discountCents,
        fulfillment: fulfillment === "pickup"
          ? { type: "pickup", handedOver: payment === "paid" && handedOver }
          : { type: "delivery", cep: cepDigits, address: { ...a, complement: a.complement || undefined, state: a.state.toUpperCase() } },
        payment: payment === "paid" ? { type: "paid", method } : { type: payment },
        notes: notes.trim() || undefined,
        notifyCustomer: notify,
      };
      const res = await api<SaleResult>("/admin/orders", { body });
      onDone();
      if (res.payment?.pixCode || res.warnings.length) setResult(res);
      else {
        toast({ message: `Venda ${res.order.code} registrada · ${brl(res.order.totalCents)}`, href: `/admin/pedidos?q=${res.order.code}`, hrefLabel: "Ver pedido" });
        onClose();
      }
    } catch (e) {
      toast({ message: e instanceof ApiError ? (e.details?.[0] ? `${e.message}: ${e.details[0].message}` : e.message) : "Não foi possível registrar a venda", kind: "error" });
    } finally { setSaving(false); }
  };

  if (result) {
    return (
      <Dialog open={open} onClose={onClose} title={`Venda ${result.order.code} registrada`}>
        <div className="adm-form">
          <p><b>{brl(result.order.totalCents)}</b> · o pedido já está em Pedidos.</p>
          {result.warnings.map((w) => <p key={w} className="sale-warn"><Icon name="clock" className="icon-sm" />{w}</p>)}
          {result.payment?.pixCode && (
            <label className="field">
              <span>Pix copia e cola{result.notified ? " (já enviado ao cliente)" : " para enviar ao cliente"}</span>
              <textarea className="input" readOnly rows={3} value={result.payment.pixCode} onFocus={(e) => e.currentTarget.select()} />
            </label>
          )}
          <div className="adm-form-actions">
            {result.payment?.pixCode && <button className="btn btn-outline btn-sm" onClick={() => { navigator.clipboard?.writeText(result.payment!.pixCode!); toast({ message: "Código Pix copiado" }); }}><Icon name="file" className="icon-sm" />Copiar código</button>}
            <button className="btn btn-primary btn-sm" onClick={onClose}>Concluir</button>
          </div>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onClose={onClose} title="Nova venda" wide>
      <div className="adm-form att-order sale">
        <p className="adm-muted att-small">Para vendas no balcão, por telefone, em feiras ou atacado combinado fora do site. O pedido entra em <b>Pedidos</b> com origem "Painel" e reserva o estoque.</p>

        <section className="sale-block">
          <h3>Cliente</h3>
          {customer ? (
            <div className="sale-picked">
              <span className="sale-avatar">{customerName.slice(0, 1).toUpperCase()}</span>
              <div>
                <b>{customerName}</b>
                <small className="adm-muted">{[customer.tradeName && customer.name, customer.phoneLabel, customer.email, `${customer.orders} ${customer.orders === 1 ? "pedido" : "pedidos"}`].filter(Boolean).join(" · ")}</small>
              </div>
              <button className="btn btn-outline btn-sm" onClick={() => setCustomer(null)}>Trocar</button>
            </div>
          ) : (
            <>
              <div className="adm-seg sale-seg" role="group" aria-label="Cliente">
                <button aria-pressed={custMode === "search"} onClick={() => setCustMode("search")}><Icon name="search" className="icon-sm" />Já é cliente</button>
                <button aria-pressed={custMode === "new"} onClick={() => setCustMode("new")}><Icon name="plus" className="icon-sm" />Cliente novo</button>
              </div>
              {custMode === "search" ? (
                <>
                  <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar por nome, empresa, e-mail ou telefone" aria-label="Buscar cliente" autoFocus />
                  <ul className="sale-results">
                    {(found.data?.customers ?? []).map((c) => (
                      <li key={c.id}>
                        <button onClick={() => setCustomer(c)}>
                          <span className="sale-avatar">{(c.tradeName ?? c.name).slice(0, 1).toUpperCase()}</span>
                          <span><b>{c.tradeName ?? c.name}</b><small className="adm-muted">{[c.tradeName && c.name, c.phoneLabel, c.email].filter(Boolean).join(" · ") || "sem contato"}</small></span>
                          <small className="adm-muted">{c.orders} {c.orders === 1 ? "pedido" : "pedidos"}{c.role === "business" ? " · B2B" : ""}</small>
                        </button>
                      </li>
                    ))}
                    {found.data && !found.data.customers.length && <li className="adm-muted sale-none">Nenhum cliente encontrado. <button className="btn-link" onClick={() => { setCustMode("new"); setNewCust((v) => ({ ...v, name: q })); }}>Cadastrar "{q}"</button></li>}
                  </ul>
                </>
              ) : (
                <div className="att-row2">
                  <label className="field" style={{ flex: 2 }}><span>Nome ou empresa</span><input className="input" value={newCust.name} onChange={(e) => setNewCust({ ...newCust, name: e.target.value })} autoFocus /></label>
                  <label className="field"><span>Telefone (opcional)</span><input className="input" value={newCust.phone} onChange={(e) => setNewCust({ ...newCust, phone: e.target.value })} inputMode="tel" placeholder="(31) 99999-0000" /></label>
                  <label className="field"><span>E-mail (opcional)</span><input className="input" type="email" value={newCust.email} onChange={(e) => setNewCust({ ...newCust, email: e.target.value })} /></label>
                </div>
              )}
            </>
          )}
        </section>

        <section className="sale-block">
          <h3>Produtos</h3>
          {products.loading && <div className="skeleton" style={{ height: 80 }} />}
          <table className="adm-table att-order-table" style={{ minWidth: 0 }}>
            <thead><tr><th>Produto</th><th>Venda</th><th>Qtd.</th><th className="num">Preço</th><th className="num">Total</th><th /></tr></thead>
            <tbody>
              {priced.length === 0 && <tr><td colSpan={6} className="adm-empty">Escolha os produtos abaixo.</td></tr>}
              {priced.map(({ l, p, units, unitCents, total: t }, i) => {
                const avail = p.availableUnits ?? p.stock.units;
                const over = units > avail;
                return (
                  <tr key={`${l.productId}-${i}`}>
                    <td><span className="adm-strong">{p.name}</span><small className={over ? "adm-warn" : "adm-muted"}>{over ? `Só ${avail} un disponíveis` : `${avail} un disponíveis`}</small></td>
                    <td>
                      <select className="select att-mini" value={l.mode} onChange={(e) => setLine(i, { mode: e.target.value as Line["mode"] })} aria-label={`Unidade ou caixa de ${p.name}`}>
                        <option value="unit">Unidade</option>
                        <option value="box">Caixa c/ {p.wholesale.boxSize}</option>
                      </select>
                    </td>
                    <td><input className="input att-mini" type="number" min={1} value={l.quantity} onChange={(e) => setLine(i, { quantity: Math.max(1, Number(e.target.value) || 1) })} aria-label={`Quantidade de ${p.name}`} /></td>
                    <td className="num">{brl(unitCents)}<small className="adm-muted">/un</small></td>
                    <td className="num">{brl(t)}</td>
                    <td className="actions"><button className="adm-icon-btn" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))} aria-label={`Remover ${p.name}`}><Icon name="trash" className="icon-sm" /></button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="att-add-line">
            <select className="select" value={pick} onChange={(e) => addLine(e.target.value)} aria-label="Adicionar produto">
              <option value="">Adicionar produto…</option>
              {(products.data?.products ?? []).filter((p) => p.active).map((p) => <option key={p.id} value={p.id} disabled={(p.availableUnits ?? p.stock.units) <= 0}>{p.name} — {brl(p.retail.priceCents)}{(p.availableUnits ?? p.stock.units) <= 0 ? " (sem estoque)" : ""}</option>)}
            </select>
          </div>
        </section>

        <div className="att-order-grid">
          <div className="adm-form" style={{ padding: 0 }}>
            <section className="sale-block">
              <h3>Entrega</h3>
              <div className="adm-seg sale-seg" role="group" aria-label="Entrega">
                <button aria-pressed={fulfillment === "pickup"} onClick={() => setFulfillment("pickup")}><Icon name="store" className="icon-sm" />Retirada no local</button>
                <button aria-pressed={fulfillment === "delivery"} onClick={() => setFulfillment("delivery")}><Icon name="truck" className="icon-sm" />Entrega</button>
              </div>
              {fulfillment === "pickup" ? (
                <label className={`sale-check ${payment !== "paid" ? "is-off" : ""}`}>
                  <input type="checkbox" checked={handedOver} disabled={payment !== "paid"} onChange={(e) => setHandedOver(e.target.checked)} />
                  <span><b>O cliente já levou os produtos</b><small className="adm-muted">{payment === "paid" ? "O pedido entra como entregue e o estoque baixa agora, pelos lotes que vencem primeiro." : "Disponível quando o pagamento já foi feito."}</small></span>
                </label>
              ) : (
                <>
                  <div className="att-row2">
                    <label className="field"><span>CEP</span><input className="input" value={cepMask(cep)} onChange={(e) => setCep(e.target.value)} inputMode="numeric" /></label>
                    <label className="field"><span>Quem recebe</span><input className="input" value={a.recipient} onChange={(e) => setA({ ...a, recipient: e.target.value })} /></label>
                  </div>
                  {quote && ("error" in quote ? <small className="adm-warn">{quote.error}</small> : <small className="adm-muted">Região {quote.region}{quote.next ? ` · próxima rota ${quote.next.split("-").reverse().slice(0, 2).join("/")}` : ""}</small>)}
                  <div className="att-row2">
                    <label className="field" style={{ flex: 3 }}><span>Rua</span><input className="input" value={a.street} onChange={(e) => setA({ ...a, street: e.target.value })} /></label>
                    <label className="field" style={{ flex: 1 }}><span>Número</span><input className="input" value={a.number} onChange={(e) => setA({ ...a, number: e.target.value })} /></label>
                  </div>
                  <div className="att-row2">
                    <label className="field"><span>Complemento</span><input className="input" value={a.complement} onChange={(e) => setA({ ...a, complement: e.target.value })} /></label>
                    <label className="field"><span>Bairro</span><input className="input" value={a.district} onChange={(e) => setA({ ...a, district: e.target.value })} /></label>
                  </div>
                  <div className="att-row2">
                    <label className="field" style={{ flex: 3 }}><span>Cidade</span><input className="input" value={a.city} onChange={(e) => setA({ ...a, city: e.target.value })} /></label>
                    <label className="field" style={{ flex: 1 }}><span>UF</span><input className="input" maxLength={2} value={a.state} onChange={(e) => setA({ ...a, state: e.target.value })} /></label>
                  </div>
                </>
              )}
            </section>

            <section className="sale-block">
              <h3>Pagamento</h3>
              <div className="adm-seg sale-seg" role="group" aria-label="Pagamento">
                <button aria-pressed={payment === "paid"} onClick={() => setPayment("paid")}><Icon name="checkCircle" className="icon-sm" />Já pago</button>
                <button aria-pressed={payment === "charge"} onClick={() => setPayment("charge")}><Icon name="dollar" className="icon-sm" />Gerar Pix</button>
                <button aria-pressed={payment === "later"} onClick={() => setPayment("later")}><Icon name="clock" className="icon-sm" />A combinar</button>
              </div>
              {payment === "paid" && (
                <div className="sale-methods" role="group" aria-label="Forma de pagamento">
                  {METHODS.map((m) => <button key={m.id} className="chip" aria-pressed={method === m.id} onClick={() => setMethod(m.id)}>{m.label}</button>)}
                </div>
              )}
              <small className="adm-muted">
                {payment === "paid" ? "O pedido entra como pago e vai direto para a separação."
                  : payment === "charge" ? "Gera o código Pix com o provedor configurado em Pagamentos. Se não for pago no prazo, o pedido é cancelado e o estoque volta."
                  : "O pedido fica aguardando pagamento. Confirme depois em Pedidos → Pagamento."}
              </small>
            </section>

            <label className="field"><span>Observações do pedido</span><input className="input" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Ex.: vendido na feira de sábado" /></label>
          </div>

          <div className="att-summary">
            <h3>Resumo</h3>
            <div className="att-sum-row"><span>Produtos ({priced.reduce((s, x) => s + x.units, 0)} un)</span><b>{brl(subtotal)}</b></div>
            <div className="att-discount">
              <span>Desconto</span>
              <div className="adm-seg">
                <button aria-pressed={discountKind === "brl"} onClick={() => setDiscountKind("brl")}>R$</button>
                <button aria-pressed={discountKind === "pct"} onClick={() => setDiscountKind("pct")}>%</button>
              </div>
              <input className="input att-mini" value={discount} onChange={(e) => setDiscount(e.target.value)} placeholder={discountKind === "pct" ? "5" : "0,00"} inputMode="decimal" aria-label="Desconto" />
            </div>
            {discountCents > 0 && <div className="att-sum-row adm-neg"><span>Desconto</span><b>−{brl(discountCents)}</b></div>}
            <div className="att-sum-row"><span>{fulfillment === "pickup" ? "Retirada" : "Frete refrigerado"}</span><b>{fulfillment === "pickup" ? "Sem frete" : quote && "region" in quote ? (fee ? brl(fee) : "Grátis") : "—"}</b></div>
            <div className="att-sum-row total"><span>Total</span><b>{brl(total)}</b></div>
            {discountCents > 0 && <small className="adm-muted">{((discountCents / Math.max(1, subtotal)) * 100).toFixed(1).replace(".", ",")}% sobre os produtos (R$ {fromCents(discountCents)})</small>}
            {customer?.hasWhatsApp && (
              <label className="sale-check"><input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} /><span><b>Avisar no WhatsApp</b><small className="adm-muted">Manda o resumo{payment === "charge" ? " e o Pix" : ""} na conversa do cliente</small></span></label>
            )}
            <button className="btn btn-primary btn-block" disabled={!!missing || saving} onClick={submit}>
              {saving ? <Icon name="loader" className="icon spin" /> : <Icon name="checkCircle" className="icon-sm" />}Registrar venda
            </button>
            {missing && <small className="adm-muted" role="status">{missing}</small>}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
