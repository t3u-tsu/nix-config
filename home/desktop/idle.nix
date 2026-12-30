{
  config,
  lib,
  ...
}:

let
  cfg = config.my.home.desktop.idle;
  behaviors = {
    lock = {
      timeout = cfg.lockTimeout;
      action = "lock";
      enabled = true;
    };
  }
  // lib.optionalAttrs (cfg.screenOffTimeout != null) {
    "screen-off" = {
      timeout = cfg.screenOffTimeout;
      action = "screen_off";
      enabled = true;
    };
  }
  // lib.optionalAttrs (cfg.suspendTimeout != null) {
    suspend = {
      timeout = cfg.suspendTimeout;
      action = "lock_and_suspend";
      enabled = true;
    };
  };
  behaviorOrder = [
    "lock"
  ]
  ++ lib.optional (cfg.screenOffTimeout != null) "screen-off"
  ++ lib.optional (cfg.suspendTimeout != null) "suspend";
in
{
  options.my.home.desktop.idle = {
    enable = lib.mkEnableOption "Noctalia idle screen locking and power actions";

    lockTimeout = lib.mkOption {
      type = lib.types.ints.positive;
      default = 900;
      description = "Idle seconds before locking the screen.";
    };

    screenOffTimeout = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      description = "Idle seconds before turning monitors off (null = disabled).";
    };

    suspendTimeout = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      description = "Idle seconds before locking and suspending the system (null = disabled).";
    };
  };

  config = lib.mkIf cfg.enable {
    programs.noctalia.settings.idle = {
      behavior_order = behaviorOrder;
      behavior = behaviors;
    };
  };
}
