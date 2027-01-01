{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.services.gateway;
  toriiAgent = pkgs.callPackage ./torii-agent { };

  hasDedicatedMetricsToken = builtins.pathExists ../../../secrets/master/services/heartbeat/metrics_token.env.age;

  heartbeatToken = {
    tokenSecret = "heartbeat_token_env";
    tokenEnvVar = "HEARTBEAT_TOKEN";
  };
  metricsToken = {
    tokenSecret = "metrics_token_env";
    tokenEnvVar = "METRICS_TOKEN";
  };

  deriveWsUrl =
    role: url:
    let
      wsScheme =
        if lib.hasPrefix "https://" url then
          "wss://" + lib.removePrefix "https://" url
        else if lib.hasPrefix "http://" url then
          "ws://" + lib.removePrefix "http://" url
        else
          url;
      trimmed = lib.removeSuffix "/" wsScheme;
      base =
        if lib.hasSuffix "/ping" trimmed then
          lib.removeSuffix "/ping" trimmed
        else if lib.hasSuffix "/metrics" trimmed then
          lib.removeSuffix "/metrics" trimmed
        else
          trimmed;
    in
    "${base}/ws?role=${role}";

  agentSpec =
    if cfg.heartbeat.enable then
      {
        role = "sbc";
        wsUrl =
          if cfg.heartbeat.wsUrl != null then cfg.heartbeat.wsUrl else deriveWsUrl "sbc" cfg.heartbeat.url;
        interval = cfg.heartbeat.interval;
        # Force IPv4 so Cloudflare sees the IPv4 WAN address in CF-Connecting-IP for DDNS.
        ipv4Only = true;
      }
      // heartbeatToken
    else
      {
        role = "gcp";
        wsUrl = if cfg.metrics.wsUrl != null then cfg.metrics.wsUrl else deriveWsUrl "gcp" cfg.metrics.url;
        interval = cfg.metrics.interval;
        # Force IPv4 so Cloudflare sees the IPv4 external address in CF-Connecting-IP for DDNS.
        ipv4Only = true;
      }
      // metricsToken;
in
{
  config = lib.mkIf (cfg.enable && (cfg.heartbeat.enable || cfg.metrics.enable)) (
    lib.mkMerge [
      {
        assertions = [
          {
            assertion = !(cfg.heartbeat.enable && cfg.metrics.enable);
            message = "my.services.gateway.heartbeat.enable and my.services.gateway.metrics.enable cannot both be true on the same host.";
          }
          {
            assertion = !cfg.metrics.enable || hasDedicatedMetricsToken;
            message = "my.services.gateway.metrics.enable requires secrets/master/services/heartbeat/metrics_token.env.age; HEARTBEAT_TOKEN is not reused for metrics.";
          }
        ];
      }
      (lib.mkIf cfg.heartbeat.enable {
        age.secrets.heartbeat_token_env.rekeyFile = ../../../secrets/master/services/heartbeat/token.env.age;
      })
      (lib.mkIf cfg.metrics.enable {
        age.secrets.metrics_token_env.rekeyFile = ../../../secrets/master/services/heartbeat/metrics_token.env.age;
      })
      {
        systemd.services.torii-chan-agent = {
          description = "Torii-chan persistent WebSocket agent (${agentSpec.role})";
          after = [ "network-online.target" ];
          wants = [ "network-online.target" ];
          wantedBy = [ "multi-user.target" ];
          path = [ config.systemd.package ];
          environment.HOME = "/nonexistent";
          serviceConfig = {
            Type = "simple";
            EnvironmentFile = [ config.age.secrets.${agentSpec.tokenSecret}.path ];
            ExecStart = lib.escapeShellArgs [
              (lib.getExe toriiAgent)
              "-url"
              agentSpec.wsUrl
              "-role"
              agentSpec.role
              "-token-env"
              agentSpec.tokenEnvVar
              "-ping-interval"
              agentSpec.interval
              "-ipv4=${lib.boolToString agentSpec.ipv4Only}"
            ];
            Restart = "always";
            RestartSec = "3s";
            DynamicUser = true;
            NoNewPrivileges = true;
            ProtectSystem = "strict";
            ProtectHome = true;
            PrivateTmp = true;
            ProtectClock = true;
            # AF_UNIX is required for systemctl is-active.
            RestrictAddressFamilies = [
              "AF_INET"
              "AF_INET6"
              "AF_UNIX"
            ];
          };
        };
      }
    ]
  );
}
