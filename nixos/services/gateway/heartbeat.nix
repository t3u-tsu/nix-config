{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.services.gateway;

  heartbeatScript = pkgs.writeYshApplication {
    name = "torii-chan-heartbeat";
    runtimeInputs = [ pkgs.curl ];
    text = ''
      write -- $"Authorization: Bearer $[ENV.HEARTBEAT_TOKEN]" | curl -4 -fsS --max-time 10 -X POST -H '@-' $[ENV.HEARTBEAT_URL]
    '';
  };
in
{
  config = lib.mkIf (cfg.enable && cfg.heartbeat.enable) {
    age.secrets.heartbeat_token_env.rekeyFile = ../../../secrets/master/services/heartbeat/token.env.age;

    systemd.services.torii-chan-heartbeat = {
      description = "Send SBC liveness heartbeat to Cloudflare Worker";
      after = [ "network-online.target" ];
      wants = [ "network-online.target" ];
      environment.HEARTBEAT_URL = cfg.heartbeat.url;
      serviceConfig = {
        Type = "oneshot";
        EnvironmentFile = [ config.age.secrets.heartbeat_token_env.path ];
        ExecStart = lib.getExe heartbeatScript;
        DynamicUser = true;
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ProtectHome = true;
      };
    };

    systemd.timers.torii-chan-heartbeat = {
      description = "Periodic SBC liveness heartbeat timer";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "1min";
        OnUnitActiveSec = cfg.heartbeat.interval;
        RandomizedDelaySec = "10s";
      };
    };
  };
}
