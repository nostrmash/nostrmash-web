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
  for (const [index, server] of servers.entries()) {
    server.on("connection", (socket) => {
      socket.on("message", (wire) => {
        const [type, id, ...filters] = JSON.parse(String(wire));
        if (type !== "REQ") return;
        const replica = [...new Set(sends.map(({ url }) => url))][index];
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
    targets: servers.map((server) => `ws://127.0.0.1:${server.address().port}`),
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
