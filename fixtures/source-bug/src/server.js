// Minimal checkout API.
'use strict';

const http = require('node:http');
const { orderTotal } = require('./orders/total.js');
const { formatAmount } = require('./orders/format.js');

function createOrder(req, res, body) {
  const order = JSON.parse(body);
  let total;
  try {
    total = orderTotal(order);
  } catch (err) {
    console.error(new Date().toISOString(), 'ERROR [checkout] POST /api/orders 500', err.stack);
    res.writeHead(500).end();
    return;
  }
  res.writeHead(201, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ total: formatAmount(total) }));
}

http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => createOrder(req, res, body));
}).listen(3000);
