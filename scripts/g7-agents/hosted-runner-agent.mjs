import { clearInterval, setInterval } from "node:timers";
import { getConfigSecrets } from "./config.mjs";

const HEARTBEAT_INTERVAL_MS = 20_000;

export async function startHostedRunnerAgent({ config, client, employeeId, logger = null }) {
  const secrets = getConfigSecrets(config);
  const { orgId, roomId, run, hostedRunner } = config;
  const log = logger ?? { info: () => {}, warn: () => {}, error: () => {} };

  if (!hostedRunner || !secrets.runnerApiKey) {
    throw new Error("Hosted runner configuration is required.");
  }

  let runnerConfigured = false;
  let hbPat = null;
  let mintedTokenId = null;
  let heartbeatTimer = null;
  let stopped = false;
  let stopPromise = null;

  async function stop() {
    if (stopPromise) return stopPromise;
    stopped = true;
    stopPromise = (async () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (hbPat) {
        await client
          .postRoomHeartbeat(roomId, hbPat, {
            state: "offline",
            delivery_mode: "hosted_runner",
            active_work_count: 0,
          })
          .catch(() => {});
      }
      if (runnerConfigured) {
        await client.deleteRunner(orgId, employeeId).catch(() => {});
        runnerConfigured = false;
      }
      if (mintedTokenId) {
        await client.revokeToken(orgId, mintedTokenId).catch(() => {});
        mintedTokenId = null;
      }
      hbPat = null;
    })();
    return stopPromise;
  }

  try {
    const runnerPayload = {
      provider: hostedRunner.provider,
      model: hostedRunner.model,
      api_key: secrets.runnerApiKey,
      ...(hostedRunner.baseUrl ? { base_url: hostedRunner.baseUrl } : {}),
      max_tokens: hostedRunner.maxTokens,
      monthly_budget_cents: hostedRunner.monthlyBudgetCents,
      system_prompt: hostedRunner.systemPrompt,
      status: "active",
    };

    const runnerRes = await client.putRunner(orgId, employeeId, runnerPayload);
    runnerConfigured = true;

    const minted = await client.mintBotPat({
      orgId,
      employeeId,
      run,
      mode: "hosted-hb",
      scopes: ["room.read"],
      expiresInDays: 1,
    });
    hbPat = minted.token;
    mintedTokenId = minted.id;

    await client.postRoomHeartbeat(roomId, hbPat, {
      state: "online",
      delivery_mode: "hosted_runner",
      active_work_count: 0,
    });

    heartbeatTimer = setInterval(() => {
      if (stopped || !hbPat) return;
      void client
        .postRoomHeartbeat(roomId, hbPat, {
          state: "online",
          delivery_mode: "hosted_runner",
          active_work_count: 0,
        })
        .catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref();

    log.info(
      `hosted_runner agent started (${employeeId}) provider=${hostedRunner.provider} model=${hostedRunner.model}`,
    );

    return {
      mode: "hosted_runner",
      employeeId,
      runnerId: runnerRes?.id ?? null,
      provider: hostedRunner.provider,
      model: hostedRunner.model,
      apiKeyHint: runnerRes?.api_key_hint ?? null,
      stop,
    };
  } catch (err) {
    await stop().catch(() => {});
    throw err;
  }
}
