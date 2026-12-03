import { once } from "node:events";
import { WebSocketServer } from "ws";

/** Loopback fixtures for the Go verifier's test-only private-network option. */
export async function readbackRelays(sends) {
  const servers = [0, 1].map(
    () =>
      new WebSocketServer({
        host: "127.0.0.1",
        port: 0,
        maxPayload: 64 * 1024,
      })
  );
  for (const server of servers) {
    server.on("connection", (socket, request) => {
      const replica = Buffer.from(request.url.slice(1), "base64url").toString();
      socket.on("message", (wire) => {
        const [type, id, ...filters] = JSON.parse(String(wire));
        if (type !== "REQ") return;
        const events = sends.filter(({ url }) => url === replica).map(({ event }) => event);
        for (const event of events) {
          if (
            filters.some(
              (filter) =>
                (!filter.ids || filter.ids.includes(event.id)) &&
                (!filter.kinds || filter.kinds.includes(event.kind)) &&
                (!filter.authors || filter.authors.includes(event.pubkey))
            )
          ) {
            socket.send(JSON.stringify(["EVENT", id, event]));
          }
        }
        socket.send(JSON.stringify(["EOSE", id]));
      });
    });
  }
  await Promise.all(servers.map((server) => once(server, "listening")));
  return {
    targetsFor(event, requested) {
      const accepted = new Set(
        sends.filter((send) => send.event.id === event.id).map(({ url }) => url)
      );
      return requested
        .filter((url) => accepted.has(url))
        .slice(0, servers.length)
        .map((url, index) => {
          const path = Buffer.from(url).toString("base64url");
          return `ws://127.0.0.1:${servers[index].address().port}/${path}`;
        });
    },
    async close() {
      await Promise.all(
        servers.map(
          (server) =>
            new Promise((resolve) => {
              for (const socket of server.clients) socket.terminate();
              server.close(resolve);
            })
        )
      );
    },
  };
}
