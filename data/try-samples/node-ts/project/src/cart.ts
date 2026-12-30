// Cart totals for the checkout service.
export interface CartLine {
  sku: string;
  quantity: number;
}

const PRICES: Record<string, { price: number }> = {
  'tee-black-m': { price: 19.5 },
  'mug-white': { price: 8 },
  'cap-navy': { price: 14.25 },
};

export function lineTotal(line: CartLine): number {
  const item = PRICES[line.sku];
  return item.price * line.quantity;
}

export function cartTotal(lines: CartLine[]): number {
  let total = 0;
  for (const line of lines) total += lineTotal(line);
  return Math.round(total * 100) / 100;
}
