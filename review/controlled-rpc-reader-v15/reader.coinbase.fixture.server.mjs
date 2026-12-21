import http from "node:http";

const transactionTime = 1797850000;
const minute = Math.floor(transactionTime / 60) * 60;
const candles = [[minute, 149, 151, 150.5, 150, 1000]];

http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (!url.pathname.endsWith("/products/SOL-USD/candles") ||
      url.searchParams.get("granularity") !== "60" ||
      Date.parse(url.searchParams.get("start") ?? "") / 1000 !== minute) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unexpected historical candle request", path: url.pathname, query: Object.fromEntries(url.searchParams) }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(candles));
}).listen(3003, "127.0.0.1");
