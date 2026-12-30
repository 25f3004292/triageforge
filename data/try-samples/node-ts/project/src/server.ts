// Checkout HTTP handler: POST /checkout with {"lines":[{"sku":"...","quantity":1}]}.
import http from 'node:http';
import { cartTotal } from './cart.ts';
import type { CartLine } from './cart.ts';

function readJson(req: http.IncomingMessage): Promise<{ lines?: CartLine[] }> {
  return new Promise((resolve, reject) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(text || '{}'));
      } catch (err) {
        reject(err);
      }
    });
  });
}

async function handleCheckout(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const body = await readJson(req);
  const total = cartTotal(body.lines ?? []);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ total }));
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/checkout') {
    handleCheckout(req, res).catch((err) => {
      console.error(`POST /checkout 500 ${err.stack}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'checkout failed' }));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(Number(process.env.PORT ?? 8080), () => console.log('checkout-service listening'));
