{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.services.gateway;

  hasDedicatedMetricsToken = builtins.pathExists ../../../secrets/master/services/heartbeat/metrics_token.env.age;

  heartbeatToken = {
    tokenSecret = "heartbeat_token_env";
    tokenEnvVar = "HEARTBEAT_TOKEN";
  };
  metricsToken =
    if hasDedicatedMetricsToken then
      {
        tokenSecret = "metrics_token_env";
        tokenEnvVar = "METRICS_TOKEN";
      }
    else
      heartbeatToken;

  mkReporter =
    {
      name,
      hostLabel,
      url,
      interval,
      description,
      tokenSecret,
      tokenEnvVar,
    }:
    let
      script = pkgs.writeYshApplication {
        inherit name;
        runtimeInputs = [
          pkgs.curl
          pkgs.gawk
          pkgs.coreutils
          config.systemd.package
        ];
        text = ''
          shopt --unset verbose_errexit

          func read_file_safe(path) {
            try { test -r $path }
            if (_error.code !== 0) { return (null) }
            var raw = ""
            try { read --all (&raw) < $path }
            if (_error.code !== 0) { return (null) }
            return (raw)
          }

          func read_uptime_sec() {
            var raw = read_file_safe('/proc/uptime')
            if (type(raw) !== 'Str') { return (null) }
            var fields = split(raw.trim())
            if (len(fields) < 1) { return (null) }
            var sec = null
            try { setvar sec = int(float(fields[0])) }
            return (sec)
          }

          func read_load() {
            var raw = read_file_safe('/proc/loadavg')
            if (type(raw) !== 'Str') { return (null) }
            var fields = split(raw.trim())
            if (len(fields) < 3) { return (null) }
            var loads = null
            try { setvar loads = [float(fields[0]), float(fields[1]), float(fields[2])] }
            return (loads)
          }

          func read_mem_mb() {
            var raw = read_file_safe('/proc/meminfo')
            if (type(raw) !== 'Str') { return ([null, null]) }
            var total = null
            var avail = null
            var parts = []
            for line in (raw.split(u'\n')) {
              if (line.startsWith('MemTotal:')) {
                setvar parts = split(line)
                if (len(parts) >= 2) { try { setvar total = int(parts[1]) // 1024 } }
              } elif (line.startsWith('MemAvailable:')) {
                setvar parts = split(line)
                if (len(parts) >= 2) { try { setvar avail = int(parts[1]) // 1024 } }
              }
            }
            return ([total, avail])
          }

          func read_disk_used_pct() {
            var out = ""
            try { setvar out = $(df -P / 2>/dev/null | awk 'NR==2 {gsub(/%/, "", $5); print $5}') }
            if (_error.code !== 0 or out.trim() === "") { return (null) }
            var pct = null
            try { setvar pct = int(out.trim()) }
            return (pct)
          }

          func read_cpu_temp_c() {
            var raw = read_file_safe('/sys/class/thermal/thermal_zone0/temp')
            if (type(raw) !== 'Str' or raw.trim() === "") { return (null) }
            var temp = null
            try {
              var tenths = (int(raw.trim()) + 50) // 100
              setvar temp = float(tenths) / 10.0
            }
            return (temp)
          }

          func service_state(unit) {
            var state = ""
            # systemctl exits non-zero for inactive/failed units while still printing the state.
            try { setvar state = $(systemctl is-active $unit 2>/dev/null || true).trim() }
            if (state === "") { return ('unknown') }
            return (state)
          }

          var mem = read_mem_mb()
          var body = toJson({
            host: '${hostLabel}',
            uptimeSec: read_uptime_sec(),
            load: read_load(),
            memTotalMb: mem[0],
            memAvailMb: mem[1],
            diskUsedPct: read_disk_used_pct(),
            cpuTempC: read_cpu_temp_c(),
            services: {
              nebula: service_state('nebula@nebula0.service'),
              cloudflared: service_state('cloudflared-emergency-ssh.service'),
            },
          })

          write -- $"Authorization: Bearer $[ENV.${tokenEnvVar}]" | curl -4 -fsS --max-time 10 -X POST \
            -H '@-' \
            -H 'Content-Type: application/json' \
            --data $body \
            $[ENV.HEARTBEAT_URL]
        '';
      };
    in
    {
      systemd.services.${name} = {
        description = "Send ${description} to Cloudflare Worker";
        after = [ "network-online.target" ];
        wants = [ "network-online.target" ];
        environment.HEARTBEAT_URL = url;
        serviceConfig = {
          Type = "oneshot";
          EnvironmentFile = [ config.age.secrets.${tokenSecret}.path ];
          ExecStart = lib.getExe script;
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

      systemd.timers.${name} = {
        description = "Periodic ${description} timer";
        wantedBy = [ "timers.target" ];
        timerConfig = {
          OnBootSec = "1min";
          OnUnitActiveSec = interval;
          RandomizedDelaySec = "10s";
        };
      };
    };
in
{
  config = lib.mkIf (cfg.enable && (cfg.heartbeat.enable || cfg.metrics.enable)) (
    lib.mkMerge [
      (lib.mkIf (cfg.heartbeat.enable || (cfg.metrics.enable && !hasDedicatedMetricsToken)) {
        age.secrets.heartbeat_token_env.rekeyFile = ../../../secrets/master/services/heartbeat/token.env.age;
      })
      (lib.mkIf (cfg.metrics.enable && hasDedicatedMetricsToken) {
        age.secrets.metrics_token_env.rekeyFile = ../../../secrets/master/services/heartbeat/metrics_token.env.age;
      })
      (lib.mkIf cfg.heartbeat.enable (
        mkReporter (
          {
            name = "torii-chan-heartbeat";
            hostLabel = "sbc";
            url = cfg.heartbeat.url;
            interval = cfg.heartbeat.interval;
            description = "SBC liveness heartbeat";
          }
          // heartbeatToken
        )
      ))
      (lib.mkIf cfg.metrics.enable (
        mkReporter (
          {
            name = "torii-chan-metrics";
            hostLabel = "gcp";
            url = cfg.metrics.url;
            interval = cfg.metrics.interval;
            description = "GCP standby metrics";
          }
          // metricsToken
        )
      ))
    ]
  );
}
