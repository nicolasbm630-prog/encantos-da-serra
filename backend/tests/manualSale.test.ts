import { describe, expect, test } from "bun:test";
import { manualSaleSchema, pickupAddress } from "../src/repos/manualSale";

const base = {
  customer: { name: "Maria Balcão", phone: "(31) 99999-0000" },
  items: [{ productId: 1, mode: "unit", quantity: 2 }],
  fulfillment: { type: "pickup" },
  payment: { type: "paid", method: "dinheiro" },
};

describe("nova venda no painel", () => {
  test("aceita venda de balcão paga e entregue na hora", () => {
    const r = manualSaleSchema.safeParse({ ...base, fulfillment: { type: "pickup", handedOver: true } });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.discountCents).toBe(0);
      expect(r.data.notifyCustomer).toBe(false);
    }
  });

  test("não deixa marcar como entregue na hora sem pagamento", () => {
    const r = manualSaleSchema.safeParse({ ...base, fulfillment: { type: "pickup", handedOver: true }, payment: { type: "later" } });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues[0]!.path).toEqual(["fulfillment", "handedOver"]);
  });

  test("entrega exige CEP e endereço completos", () => {
    expect(manualSaleSchema.safeParse({ ...base, fulfillment: { type: "delivery", cep: "123" } }).success).toBe(false);
    const ok = manualSaleSchema.safeParse({
      ...base,
      fulfillment: { type: "delivery", cep: "30140-071", address: { recipient: "Maria", street: "Rua A", number: "10", district: "Centro", city: "Belo Horizonte", state: "MG" } },
      payment: { type: "charge" },
    });
    expect(ok.success).toBe(true);
  });

  test("aceita cliente já cadastrado pelo id", () => {
    expect(manualSaleSchema.safeParse({ ...base, customer: { userId: 7 } }).success).toBe(true);
  });

  test("recusa venda sem itens e forma de pagamento desconhecida", () => {
    expect(manualSaleSchema.safeParse({ ...base, items: [] }).success).toBe(false);
    expect(manualSaleSchema.safeParse({ ...base, payment: { type: "paid", method: "cheque" } }).success).toBe(false);
  });

  test("retirada grava um endereço que identifica o pedido", () => {
    expect(pickupAddress("Maria").street).toBe("Retirada no local");
    expect(pickupAddress("Maria").recipient).toBe("Maria");
  });
});
