# LiteLLM Proxy

Connect your LiteLLM Proxy to HypAware to see the model requests it handles in
**Sessions** and their token usage in **Usage**. The proxy sends traces
directly to your HypAware server through LiteLLM's OpenTelemetry v2 exporter.
There is no collector to run and no client software to install. Collection
starts with new requests once the proxy restarts with the new settings.

This integration is in beta: it depends on LiteLLM's OpenTelemetry v2, which
LiteLLM ships as an opt-in feature that is off by default.

## 1. Create a credential in HypScope

You'll need access to your LiteLLM Proxy's `config.yaml` and environment, and
the ability to restart it. In HypScope, sign in as an admin of the organization
that should receive the traces. If you host HypAware yourself, your server must
have LiteLLM ingestion deployed and be reachable from the proxy.

1. Open **Service accounts** in [HypScope](https://app.hypaware.ai/service-accounts)
   and choose **Connect LiteLLM**.
2. Under **Service account**, select **Create a new service account**, then
   **Create account and auth token**. Give the account a recognizable name
   and choose **Create account**. To use an existing account, select an
   enabled one and choose **Create LiteLLM auth token**.
3. Enter an **Auth token name** that identifies this proxy, such as
   `LiteLLM production`, and choose **Create auth token**.
4. Keep the dialog open. You'll use **Copy configuration** and **Copy
   environment** in the next step. HypScope shows the secret only once. If you
   close the dialog before copying it, revoke the unused token and create a
   replacement.

The environment block contains a **HypAware service-account token**. It can
submit LLM logs and query your organization until revoked. Keep it in the
proxy's environment, not in `config.yaml`. Your model provider keys stay in
LiteLLM.

## 2. Configure the proxy

The proxy needs LiteLLM 1.106.5 or newer, with `opentelemetry-sdk` and
`opentelemetry-exporter-otlp` installed. Add them if your LiteLLM image does not
include them.

1. Merge the copied configuration into `config.yaml`, keeping any callbacks and
   exporters you already have. For hosted HypAware it is:

   ```yaml
   litellm_settings:
     callbacks: ["otel"]
   callback_settings:
     otel:
       exporters:
         - kind: http/json
           endpoint: https://app.hypaware.ai
           headers: os.environ/HYP_AWARE_OTEL_HEADERS
   ```

   The `http/json` exporter is required. The exporter adds `/v1/traces` to the
   endpoint.
2. Set the copied environment variables on the proxy:

   ```dotenv
   LITELLM_OTEL_V2=true
   HYP_AWARE_OTEL_HEADERS="Authorization=Bearer <service-account-secret>"
   OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=no_content
   ```

3. Restart the proxy.

## What is recorded

By default the proxy exports metadata only, such as the model, timing, token
usage, the cost LiteLLM reports, and the end-user ID your application sends
with a request, which can be an email address. HypAware stores that end-user ID
as the request's user, and keeps every span the proxy exports, with all its
attributes. No prompt or response text leaves the proxy.

To record message content too, set
`OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=span_only` and restart the
proxy. Prompts, responses and tool messages in the request then appear in
Sessions. HypAware reads content from the spans, so content that LiteLLM writes
to log events alone (`event_only`) does not appear in Sessions. Before content
is stored, HypAware masks credentials it recognizes in it. Masking is
pattern-based and does not catch everything.

Each model call through the proxy becomes one request in Sessions, with the
input it was sent and the response. To group related calls into one session,
set `metadata.session_id` on your model requests. LiteLLM's code turns it into
the conversation ID that HypAware groups by, but we have not run that path
end to end. Without it, HypAware groups by trace ID. If your application
resends the conversation history with each call, earlier messages appear in
more than one request. The proxy's own
internal work (authentication, guardrails, routing and database calls) is kept
as raw spans and does not appear as requests.

A request can have token usage with no cost. HypAware records a USD cost only
when LiteLLM reports one.

## 3. Verify a request in Sessions and Usage

1. Send a model request through the proxy, such as `Reply with the word maple.`,
   with `metadata.session_id` set to a unique value like `setup-check-01`.
   Note the time and model.
2. In HypScope, wait for **Receiving LiteLLM requests** on the setup page, or
   choose **Check again** if it has stopped checking. Choose **View collected
   sessions** and open the session for your request. Match its time and model.
3. Under **Service accounts**, open the account and choose **View usage**. Use a
   date range that includes your test and check the model and tokens.

Traces record what reached the proxy and the model. They cannot tell you which
tools ran in your application, which local files changed, or what was committed
to git.

## Limits

- Only new requests are collected. There is no history import, and HypAware
  does not poll LiteLLM's API or need a LiteLLM management key.
- The setup uses LiteLLM's OpenTelemetry v2. LiteLLM's older OpenTelemetry
  integration is a separate feature and is not covered here.

## Stop collecting

- To pause collection, remove the HypAware exporter from `config.yaml` and
  restart the proxy.
- To invalidate the credential, open the service account in HypScope and
  revoke the named auth token. The proxy's next upload is refused. Other tokens
  on the account keep working.
- To retire the whole account, choose **Disable account** and confirm. This
  stops all its tokens. Previously collected sessions and usage remain
  available.

For more about the exporter settings, see
[LiteLLM's OpenTelemetry v2 guide](https://docs.litellm.ai/docs/observability/opentelemetry_v2).
