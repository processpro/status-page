# ProcessPro Status Page

Deploys [Uptime Kuma](https://github.com/louislam/uptime-kuma) to Azure App Service with persistent storage, plus a staff-only `/internal` gateway for single-tenant client apps.

## Public vs internal

| URL | Audience | Contents |
|---|---|---|
| `https://status.processpro.io/` | External | Regional ProcessPro instances, SQL servers, and other products (Uptime Kuma status page) |
| `https://status.processpro.io/internal` | Staff only | Individual single-app services such as `giltrapgroup.processpro.io` and `toyota.processpro.io` |

The public page must not list client-specific apps. Staff sign-in for `/internal` uses Entra ID and allows only `@processpro.io` and `@processpro.com` accounts (same domain gate as Sentinel).

`/internal/vitals` is staff only. It reads Azure Monitor every 5 minutes: one card per App Service plan and one card per SQL server. A plan’s percentage is app memory (working set) divided by the memory left for apps. Azure supplies the plan size and the working set. 2 GB of the plan is held for the operating system and the App Service platform, so filling the bar does not fill the machine. The line is 85% (amber from 70%). “Including cache” is Azure’s memory percentage, which also counts Windows file cache. CPU on a plan turns red when the last hour averages over 40%, or CPU stays above 80% for 15 minutes. Open a card for the 24-hour, 7-day, or 30-day line and the apps or databases on that server.

The status app uses its system-assigned identity. The Bicep deployment grants that identity Reader on the subscription so it can list the servers and read metrics. Metrics stay in Azure Monitor. They are not copied into Log Analytics.

## Architecture

The container image is based on `louislam/uptime-kuma` and adds a small Node gateway that:

1. Proxies all non-internal traffic to Uptime Kuma (public status + admin UI)
2. Protects `/internal` with Microsoft Entra ID (OIDC)
3. Probes configured `{client}.processpro.io` hosts and renders an internal status table

Persistent Kuma data remains on the Azure Files mount at `/app/data`.

## Entra app registration

Create (or reuse) an Entra app registration in tenant `3e7621c2-c426-4849-8d9e-a6dc68f2dda9`:

- Redirect URI (Web): `https://status.processpro.io/internal/callback`
- Front-channel logout URL (optional): `https://status.processpro.io/internal/logout`
- Issue a client secret

Set these App Service settings (also parameterized in Bicep):

- `AZURE_AD_TENANT_ID`
- `AZURE_AD_CLIENT_ID`
- `AZURE_AD_CLIENT_SECRET`
- `SESSION_SECRET` (random string)
- `BASE_URL=https://status.processpro.io`
- `ALLOWED_EMAIL_DOMAINS=processpro.io,processpro.com`
- `SINGLE_APP_SERVICES=champion,freetrial,giltrapgroup,mcalpinehussmann,orc,toyota,vga,wisegroup`
- `WEBSITES_PORT=8080`

Optional: `DEMO_APP_SERVICES` for demo tenants (comma-separated subdomains).

## Teams down and recovery alerts

The gateway polls the public Uptime Kuma status page every 60 seconds and posts to a Microsoft Teams Workflows webhook when a public monitor is confirmed down, still down, or recovered. Internal single-app sites probed by the gateway are not included.

Heartbeat status `0` is down and `1` is up. Status `2` (pending) and `3` (maintenance) are not down. A monitor is confirmed down after `ALERT_FAILED_CHECKS` consecutive down checks (default 2). While it stays down, the gateway re-alerts at most once per `ALERT_REALERT_MINUTES` (default 60). Recovery is sent when a confirmed-down monitor reports up again. If Kuma itself cannot be read for the same number of consecutive checks, the gateway sends an unreachable alert and a recovery note when Kuma is readable again.

Events from one check are batched into one Adaptive Card. Times use the `ALERT_TIME_ZONE` time zone, UTC by default. Example:

- `🔴 ProcessPro down: Europe (21 Dec, 08:28 UTC) https://status.processpro.io/`
- `✅ Recovered: Europe (21 Dec, 08:52 UTC) https://status.processpro.io/`

Alert state is stored on the data volume at `alerts-state.json` next to the other gateway files (`/app/data/status-gateway/` in the container). A restart does not re-alert for an outage that was already notified, and a recovery is still sent after restart.

If `TEAMS_ALERT_WEBHOOK_URL` is unset, alerting stays off, the gateway logs that once, and polling continues.

### Alert settings

| Setting | Default | Meaning |
|---|---|---|
| `TEAMS_ALERT_WEBHOOK_URL` | _(empty)_ | Teams Workflows HTTP POST URL. Empty disables delivery. Never commit this value. |
| `TEAMS_ALERTS_ENABLED` | `true` | On/off switch. Set to `false` to keep the URL configured but stop posting. |
| `ALERT_FAILED_CHECKS` | `2` | Consecutive down (or Kuma unreachable) checks before the first alert. |
| `ALERT_REALERT_MINUTES` | `60` | Minimum minutes between repeat alerts while a monitor or Kuma stays down. |
| `ALERT_WEBHOOK_TIMEOUT_MS` | `8000` | Timeout for the webhook POST. Failed sends are retried on the next cycle. |
| `ALERT_TIME_ZONE` | `UTC` | IANA time zone for the times in alert messages, for example `Pacific/Auckland` (shown as NZDT or NZST). An invalid zone falls back to UTC. |

### Daily heartbeat

The gateway can post one daily heartbeat to the same Teams webhook, listing every public monitor with its uptime over the last 24 hours and its current status. Monitors are grouped and ordered as on the status page. If two monitors in different groups share a name, the group name is added in parentheses.

The time is set with `HEARTBEAT_TIME_UTC` as `HH:MM` in UTC. If it is empty or not set, the daily heartbeat is off. An invalid value is logged once and treated as off. The heartbeat uses the same webhook and on/off switch as the alerts: it is not sent when `TEAMS_ALERT_WEBHOOK_URL` is empty or `TEAMS_ALERTS_ENABLED` is off. Times in the message use `ALERT_TIME_ZONE`.

The heartbeat is sent at most once per UTC day. The date of the last heartbeat is saved in `alerts-state.json`, so a restart does not send it twice. If the gateway is not running at the set time, or Kuma cannot be read or the send fails, it tries again on later polls for up to 60 minutes after the set time. If it still has not been sent after that hour, it waits for the next day.

| Setting | Default | Meaning |
|---|---|---|
| `HEARTBEAT_TIME_UTC` | _(empty)_ | Time of the daily heartbeat as `HH:MM` in UTC, for example `19:00` for 08:00 NZDT. Empty turns it off. Bicep sets `19:00`. |

Bicep exposes the same settings on the App Service. Pass `teamsAlertWebhookUrl` at deploy time; it is a `@secure()` parameter and is not stored in `main.bicepparam`.

### Teams Workflows flow setup

Flow owners: Andre and James. Messages go to the **Core Team** group chat as Flow bot.

1. In Teams, open Workflows (or Power Automate) and create a flow from the template **Post to a channel when a webhook request is received**, or start from **When a Teams webhook request is received**.
2. Set the trigger to accept the Adaptive Card payload (`type: message` with an Adaptive Card attachment).
3. Add **Post card in a chat or channel**. Post as Flow bot. Post in **Group chat**. Choose **Core Team**. Use the trigger body as the card content.
4. Save the flow and copy the HTTP POST URL from the webhook trigger.
5. Set `TEAMS_ALERT_WEBHOOK_URL` on the status App Service (or pass `teamsAlertWebhookUrl` when deploying Bicep). Leave `TEAMS_ALERTS_ENABLED=true`.
6. Confirm Andre and James are owners of the flow so they can rotate the URL later.

Do not put the webhook URL in git, logs, or chat.

## Container image

GitHub Actions builds and pushes `ghcr.io/processpro/status-page:latest` from `main`.

Local gateway checks:

```bash
cd gateway
npm install
npm test
AUTH_DISABLED=true INTERNAL_ONLY=true npm start
# open http://localhost:8080/internal
```

## Azure deployment (Bicep)

This deployment creates/configures:

- Resource Group
- App Service Plan
- App Service (custom status-page image)
- Storage Account with file share (persistent `/app/data`)

### Deploy with Azure CLI

```bash
az deployment sub create --location australiaeast --template-file bicep/deploy/main.bicep --parameters bicep/deploy/main.bicepparam \
  azureAdClientId="<entra-app-client-id>" \
  azureAdClientSecret="<entra-app-client-secret>" \
  sessionSecret="<random-session-secret>" \
  teamsAlertWebhookUrl="<teams-workflows-webhook-url>"
```

If the GHCR package is private, also pass `dockerRegistryServerUser` / `dockerRegistryServerPassword`.

### Parameters

| Parameter | Default | Description |
|---|---|---|
| location | australiaeast | Location for the resource group / app resources |
| resourceGroupName | processpro-global | Resource group for the app service |
| appServicePlanName | processpro-status | App service plan name |
| appServicePlanSku | B1 | App service plan SKU |
| appServicePlanTier | Basic | App service plan tier |
| webAppName | processpro-status-page | Web app name / default hostname |
| storageName | processprostorage01 | Storage account for the Kuma file share |
| fileShareName | processpro-status | File share name |
| dockerImage | ghcr.io/processpro/status-page:latest | Gateway + Kuma image |
| statusBaseUrl | https://status.processpro.io | Public base URL for OIDC |
| azureAdTenantId | ProcessPro tenant | Entra tenant for staff login |
| azureAdClientId | _(empty)_ | Entra app client ID |
| azureAdClientSecret | _(empty)_ | Entra app client secret |
| sessionSecret | _(empty)_ | Gateway session secret |
| singleAppServices | production client list | Comma-separated client subdomains |
| teamsAlertsEnabled | true | Enable Teams down and recovery alerts |
| alertFailedChecks | 2 | Consecutive failed checks before a down alert |
| alertRealertMinutes | 60 | Minutes between repeat down alerts |
| alertWebhookTimeoutMs | 8000 | Teams webhook POST timeout in milliseconds |
| alertTimeZone | UTC | IANA time zone for alert message times |
| heartbeatTimeUtc | 19:00 | Daily heartbeat time as HH:MM in UTC (08:00 NZDT); empty turns it off |
| teamsAlertWebhookUrl | _(empty)_ | Secure Teams Workflows webhook URL |

## Upstream docs

The original Uptime Kuma-on-Azure Bicep template this repo started from is documented upstream at [yzwijsen/deploy-uptime-kuma-azure](https://github.com/yzwijsen/deploy-uptime-kuma-azure).
