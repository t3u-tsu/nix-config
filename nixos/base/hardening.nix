{ config, lib, ... }:
{
  boot.kernel.sysctl = {
    "kernel.yama.ptrace_scope" = 1;
    "kernel.kptr_restrict" = 2;
    "kernel.dmesg_restrict" = 1;
    "fs.protected_hardlinks" = 1;
    "fs.protected_symlinks" = 1;
    "fs.protected_fifos" = 2;
    "fs.protected_regular" = 2;
    "net.ipv4.tcp_syncookies" = 1;
  };

  services.journald.settings.Journal.SystemMaxUse = "500M";

  security = {
    sudo = {
      wheelNeedsPassword = true;
      execWheelOnly = true;
    };

    auditd = {
      enable = true;
      # Cap audit logs at ~32 MiB (4 x 8 MiB) to protect small SBC storage.
      settings = {
        max_log_file = 8;
        num_logs = 4;
        max_log_file_action = "ROTATE";
      };
    };

    audit = {
      backlogLimit = 8192;
      # Watch-only (-w) rules avoid arch-specific syscall filters across x86_64 and aarch64.
      # Prepend -i so auditctl -R continues if a watched path is absent on first boot.
      rules = [
        "-i"
      ]
      ++ lib.optionals config.services.openssh.enable [
        "-w /etc/ssh/sshd_config -p wa -k sshd_config"
      ]
      ++ map (path: "-w ${path} -p rwa -k ssh_host_key") (
        lib.unique (
          [ "/etc/ssh/ssh_host_ed25519_key" ]
          ++ lib.optionals config.services.openssh.enable (
            map (key: key.path) config.services.openssh.hostKeys
          )
        )
      )
      ++ [
        "-w /etc/sudoers -p wa -k sudoers"
        "-w /etc/passwd -p wa -k identity"
        "-w /etc/shadow -p wa -k identity"
        "-w /etc/group -p wa -k identity"
      ];
    };
  };
}
