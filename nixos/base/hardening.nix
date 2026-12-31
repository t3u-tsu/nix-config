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
      enable = true;
      # Watch-only (-w) rules avoid arch-specific syscall filters across x86_64 and aarch64.
      # Prepend -i so auditctl -R continues if a watched parent directory is absent on first boot.
      rules = [
        "-i"
      ]
      ++ lib.optionals config.services.openssh.enable [
        "-w /etc/ssh/sshd_config -p wa -k sshd_config"
      ]
      ++ [
        "-w /etc/ssh/ssh_host_ed25519_key -p rwa -k ssh_host_key"
        "-w /etc/sudoers -p wa -k sudoers"
        "-w /etc/passwd -p wa -k identity"
        "-w /etc/shadow -p wa -k identity"
        "-w /etc/group -p wa -k identity"
      ];
    };
  };
}
