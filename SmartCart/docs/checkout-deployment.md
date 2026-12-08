# Deploy SmartCart checkout

SmartCart's Next.js UI, agent, product matching, and MongoDB session authentication run on Vercel. A dedicated Node.js process handles retailer sign-in, verification, and cart operations. Vercel signs each operation over HTTPS. The worker loads the current basket from MongoDB, checks the shopper and revision, and reuses SmartCart's existing retailer adapters. It retains encrypted retailer browser state in the existing store session collection.

Use one worker replica. Pending verification pages expire after five minutes and live in that worker's memory. A restart can require a fresh code. Linked retailer sessions persist in MongoDB as long as the retailer accepts them and the encryption key stays the same.

The Docker image installs the pinned dependencies from `checkout-runtime/package-lock.json`. Keep its Playwright version in sync with the app when upgrading and rebuild the image so the matching Chromium is installed.

## Retailer authorization

For each retailer, obtain written approval for SmartCart to sign users in and update their carts through the agreed API or website flow. Request the permitted sign-in and cart endpoints, authentication and OTP flow, a test account with the needed permissions, request rate limits, and any IP or region conditions. If the retailer permits browser automation, confirm whether they require an allowlist or a specific integration identity. Give them the worker's fixed outbound addresses, including every active NAT IP. Keep the retailer out of the authorization list until these details are agreed.

Use the approved test accounts to exercise OTP, multiple products, quantity changes, removals, and the retailer cart link. An access denial, rate limit, or security challenge is returned as a distinct error. The deployment requires a supplier-approved method for completing any additional verification.

Shufersal uses its published email and password form. The worker can complete an OTP prompt when that login flow presents one. If Shufersal requires a separate member authentication flow for partner checkout, get its supported entry point and test-account instructions before enabling it.

## Environment variables

All secrets are server-side. Use the same application database on Vercel and on the worker. Configure Atlas network access for both deployments and grant the worker access to the checkout and cart collections it uses, including permission to initialize its two TTL indexes.

| Variable | Where | Value |
| --- | --- | --- |
| `MONGODB_URI` | Vercel and worker | Connection URI for the shared cluster. The credentials can be separate. |
| `MONGODB_DB_NAME` | Vercel and worker | Same application database name on both deployments |
| `SMARTCART_CHECKOUT_ENABLED` | Vercel and worker | `true` to enable checkout |
| `SMARTCART_STORE_SESSION_KEY` | Worker | Existing 32-byte checkout encryption key in base64 or 64 hexadecimal characters. Keep it when moving so the worker can load saved sessions. |
| `SMARTCART_CHECKOUT_SERVICE_KEY` | Vercel and worker | Same newly generated 32-byte HMAC key in hexadecimal on both deployments |
| `SMARTCART_CHECKOUT_SERVICE_URL` | Vercel | Worker HTTPS origin, for example `https://checkout.example.com` |
| `SMARTCART_CHECKOUT_DIAGNOSTIC_KEY` | Worker and operator only | A different 32-byte hexadecimal key. Omit to turn off the authenticated diagnostic endpoints. |
| `SMARTCART_CHECKOUT_AUTHORIZED_RETAILERS` | Worker | Comma-separated approved retailer IDs. Supported IDs are `rami_levy` and `shufersal`. An empty value disables retailer operations. |
| `SMARTCART_STORE_BROWSERS` | Worker | Concurrent operation limit. Starts at `3` by default, or `2` in the Render Blueprint. |
| `RAMI_LEVY_ONLINE_STORE_ID` | Both, optional | Fallback branch when the account has selected none. Default `331`. |
| `PORT` and `HOST` | Worker | Docker listens on `0.0.0.0:8080`. Render can override `PORT`. Direct Node development defaults to loopback. |

Generate each hexadecimal key separately with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. For a new installation only, generate the base64 encryption key with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`. Enter the values in the deployment secret managers.

## Render

1. Use the repository-root `render.yaml` as a Render Blueprint. It builds `SmartCart/Dockerfile.checkout` and uses `/readyz` for health checks.
2. Before enabling retailers, confirm the service's actual region and outbound addresses. If the retailer requires dedicated egress, configure Render dedicated outbound IPs and obtain approval for them. If the retailer requires Israeli egress, use the AWS option below.
3. Set the worker variables. Deploy one paid worker instance. Verify `GET /healthz` returns 200 and `GET /readyz` returns 200 after MongoDB and Chromium initialize.
4. Confirm the signed private readiness check and run the authorized retailer diagnostics before switching Vercel traffic. [Render Blueprint reference](https://render.com/docs/blueprint-spec) · [Render dedicated outbound IPs](https://render.com/docs/dedicated-ips)

## AWS EC2 in Israel

1. In AWS region `il-central-1`, create a VPC with a private subnet for one EC2 instance and a public subnet for a public NAT gateway with an Elastic IP. Route the worker subnet's IPv4 internet traffic through that gateway. Confirm the supplier sees the approved Elastic IP. [AWS Regions](https://docs.aws.amazon.com/global-infrastructure/latest/regions/aws-regions.html) · [AWS NAT gateway](https://docs.aws.amazon.com/vpc/latest/userguide/vpc-nat-gateway.html)
2. Provide HTTPS using a public Application Load Balancer with an ACM certificate and a DNS name such as `checkout.example.com`. Use an instance target group on port `8080` and set the health check to `/readyz`. Restrict instance ingress on 8080 to the load balancer security group. Set the load balancer idle timeout to 270 seconds so a valid browser operation can finish.
3. Install Docker Engine and the Compose plugin on the instance. In `SmartCart`, create `.env.checkout` with the worker variables above. Set permissions to owner read and write. Keep the container port at 8080. Start the worker with `docker compose -f compose.checkout.yaml up -d --build`.
4. Check the logs and readiness with `docker compose -f compose.checkout.yaml logs --tail=100 checkout` and `curl --fail https://checkout.example.com/readyz`. Retain the single worker instance when scaling the frontend.

## Vercel cutover

1. After the checkout service passes its health checks, set the Vercel Production variables `SMARTCART_CHECKOUT_ENABLED=true`, `SMARTCART_CHECKOUT_SERVICE_URL`, and `SMARTCART_CHECKOUT_SERVICE_KEY`. Keep MongoDB and Gemini settings as before. Use a separate worker and database for preview deployments that exercise checkout.
2. Remove `SMARTCART_STORE_PROXY` and `SMARTCART_STORE_RELAY` from the production configuration. Keep the previous `SMARTCART_STORE_SESSION_KEY` available for rollback until the migration is verified. The new Vercel checkout routes use the HMAC key for service calls and the worker uses the session encryption key.
3. Deploy the application. The checkout routes declare `maxDuration = 300` and use a 250-second service request deadline. Check your Vercel project's function duration settings support the route configuration.
4. Open a verified basket in SmartCart and confirm the approved retailer's checkout panel is available. Using the supplier's authorized test account, link the account, verify the code, transfer a multi-product basket, update one quantity, remove one line, and open the retailer's cart. Verify a second test shopper sees only their own cart. Repeat separately for each approved retailer.

To take checkout offline while keeping SmartCart available, set `SMARTCART_CHECKOUT_ENABLED=false` on Vercel and redeploy. Keep the frontend basket and product links available during the incident.

## Health and private diagnostics

| Endpoint | Purpose |
| --- | --- |
| `GET /healthz` | Process liveness |
| `GET /readyz` | MongoDB, checkout journal, and browser readiness |
| `GET /v1/readiness` | Service-signed readiness and allowed retailers |
| `GET /v1/diagnostics` | Operator-signed runtime readiness, Node and Chromium information |
| `POST /v1/diagnostics` | Operator-signed public sign-in form probe for an approved retailer, with no account submission |

From a trusted machine with the diagnostic key and the HTTPS service origin in the environment, run `npm run checkout:diagnostics` for runtime diagnostics or `npm run checkout:diagnostics -- rami_levy` for the page probe. The second option accepts `shufersal` as well. The page probe is limited to one call per 30 seconds per worker.

Logs carry a signed request ID and a controlled failure category. Browser startup logs distinguish module, executable, library, sandbox, context, and page failures. Supplier navigation reports status, redirects, and challenge signals without logging response bodies or login values. Check the provider logs for the actual outbound IP and have the supplier correlate a denial against its access policy.

The worker reserves request IDs in MongoDB before mutating retailer state. If a network interruption causes Vercel to retry a request, the worker uses the same ID. A worker restart after an uncertain mutation leaves the request recorded. Check the retailer cart before making another operation. Operations for one shopper are mutually exclusive, and separate shoppers can proceed concurrently.
