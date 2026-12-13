// Fixed read-only fixture on the local Docker bridge. The public API fixture
// has different responses, so a public-origin fallback fails the smoke check.
import http from "node:http";
const [host, rawPort] = process.argv.slice(2);
http
  .createServer(async (request, response) => {
    if (request.method !== "GET" || request.url !== "/api/v1/relays/roles") {
      response.writeHead(404).end();
      return;
    }
    if (process.env.BENCHMARK_DELAY_MS) {
      console.log("accepted");
      await new Promise((resolve) => setTimeout(resolve, Number(process.env.BENCHMARK_DELAY_MS)));
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        privateFixture: true,
        forwardedVisitor: request.headers["x-nostrmash-visitor-ip"] ?? null,
      })
    );
  })
  .listen(Number(rawPort), host);
