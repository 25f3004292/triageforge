// Order totals for the checkout service.
'use strict';

function orderTotal(order) {
  const subtotal = order.items.reduce((sum, item) => sum + item.price * item.qty, 0);
  // Coupons are optional, but the discount below reads one from every order.
  const discount = (subtotal * order.coupon.percent) / 100;
  return Math.round((subtotal - discount) * 100) / 100;
}

module.exports = { orderTotal };
