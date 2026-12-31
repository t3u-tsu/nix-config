import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "torii-chan-failover",
    compatibilityDate: "2026-01-01",
    entrypoint: "src/index.ts",
    domains: ["099102.xyz"],
    workersDev: false,
    env: {
      GCP_ZONE: bindings.text("asia-northeast2-a"),
      GCP_INSTANCE: bindings.text("torii-chan-gcp"),
      CF_ZONE_NAME: bindings.text("t3u.uk"),
      SBC_DNS_HOST: bindings.text("torii-chan-sbc.t3u.uk"),
      GCP_DNS_HOST: bindings.text("torii-chan-gcp.t3u.uk"),
      PROD_DOMAINS: bindings.text("torii-chan.t3u.uk,mc.t3u.uk,*.mc.t3u.uk"),
      FAILOVER_AFTER_SEC: bindings.text("30"),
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
