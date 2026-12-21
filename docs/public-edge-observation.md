# Public-edge observation

The deployed application and its public ingress have separate checks. The authenticated release canary checks the release identity and rendering. The anonymous public probes check sitemap, robots, public reads and the Relay Manager contract through the canonical public ingress. An edge challenge can prevent the second check even when the first passes.

The production Relay Manager probe on December 21, 2026 recorded a Cloudflare 403 challenge for the account lookup on Ubuntu and macOS. Both runners were in AS8075 despite using different prefixes and Cloudflare colos. The confirmation correctly returned inconclusive. The `669fa3a` deployment also passed its authenticated release check and failed independent public-edge confirmation. [Relay Manager run](https://github.com/nostrmash/nostrmash-web/actions/runs/50854388449) · [Deployment run](https://github.com/nostrmash/nostrmash-web/actions/runs/50805414425)

A workstation probe identified AS136787 through Cloudflare network trace data, distinct from AS8075. The first sample timed out on robots, sitemap, public trending reads and Relay Manager. A repeat on December 21 passed all 13 full-probe checks from the workstation, including 28 canonical sitemap URLs and the Relay Manager v2 draft contract. An independent comparison against the CI report still had required checks that CI could not observe. The workstation supplies an ad hoc vantage point. There is no registered repository or organization self-hosted Actions runner to supply a persistent second source. An internal service or Worker health check covers a different path from an anonymous visitor request.

## Interpreting probe outcomes

| Observation               | Evidence                                                                                                       |
| ------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Application failure       | The request reaches the application and its status, body or contract fails verification.                       |
| Cloudflare challenge      | The response carries the Cloudflare challenge marker. The application contract for that request is unverified. |
| Transport failure         | DNS, connection, timeout or other transport failure prevents an observation.                                   |
| Inconclusive confirmation | The required observations are missing, unavailable or come from overlapping ASNs or routed prefixes.           |

For a persistent second vantage point, use an existing owner-approved host with a distinct ASN and routed prefix. Run the existing public probe from that host and configure `PUBLIC_EDGE_CONFIRM_RUNNER` only after it can validate the canonical routes reliably. Keep the independent network check enabled. Keep Bot Fight Mode enabled. Cloudflare documents that Bot Fight Mode can challenge API traffic and applies across the domain. [Bot Fight Mode documentation](https://developers.cloudflare.com/bots/get-started/bot-fight-mode/)
