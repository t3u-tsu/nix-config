import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "torii-chan-failover",
    compatibilityDate: "2026-01-01",
    entrypoint: "src/index.js",
    domains: ["099102.xyz"],
    triggers: [
      triggers.scheduled({
        schedule: "* * * * *",
      }),
    ],
    env: {
      GCP_ZONE: bindings.text("asia-northeast2-a"),
      GCP_INSTANCE: bindings.text("torii-chan-gcp"),
      CF_ZONE_NAME: bindings.text("t3u.uk"),
      SBC_DNS_HOST: bindings.text("torii-chan-sbc.t3u.uk"),
      PROD_DOMAINS: bindings.text("torii-chan.t3u.uk,mc.t3u.uk,*.mc.t3u.uk"),
      FAILOVER_AFTER_SEC: bindings.text("180"),
      FAILBACK_STABLE_SEC: bindings.text("300"),
      FAILOVER_DO: bindings.durableObject({
        worker: "torii-chan-failover",
        exportName: "FailoverState",
      }),
    },
    exports: {
      FailoverState: exports.durableObject({
        storage: "sqlite",
      }),
    },
  },
});
