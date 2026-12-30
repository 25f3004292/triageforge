// Formats money amounts for receipts.
'use strict';

function formatAmount(amount) {
  return amount.toFixed(2) + ' EUR';
}

module.exports = { formatAmount };
