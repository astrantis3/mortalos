import { createServer, request } from "node:http";
import { chromium } from "playwright";

// Each browser sees its own loopback secure context. Proxy only to our private
// coordinator. It serves the ordinary Lab build, room relay and ticket endpoint.
createServer((req, res) => {
  const upstream = request({
    hostname: "runner", port: 8080, path: req.url, method: req.method, headers: req.headers
  }, incoming => {
    res.writeHead(incoming.statusCode, incoming.headers);
    incoming.pipe(res);
  });
  upstream.on("error", () => res.writeHead(502).end());
  req.pipe(upstream);
}).listen(8080, "127.0.0.1");

const server = await chromium.launchServer({
  host: "0.0.0.0", port: 9090, wsPath: "/pilot", headless: true,
  // Use only synthetic devices in these disposable test profiles.
  args: ["--use-fake-device-for-media-stream"]
});
server.on("close", () => process.exit(0));
