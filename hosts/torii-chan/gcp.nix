# GCP Compute Engine platform layer (e2-micro) for the shared torii-chan role.
{
  lib,
  modulesPath,
  pkgs,
  ...
}:

let
  gcpFetchHostKey = pkgs.writeYshApplication {
    name = "gcp-fetch-host-key";
    runtimeInputs = [
      pkgs.curl
      pkgs.coreutils
      pkgs.openssh
      pkgs.systemd
    ];
    text = ''
      const METADATA_URL = 'http://169.254.169.254/computeMetadata/v1'
      const SECRET_NAME = 'torii-chan-ssh-host-key'
      const KEY_PATH = '/etc/ssh/ssh_host_ed25519_key'

      var tmp_key = ""
      var tmp_pub = ""
      trap --add EXIT {
        if (len(tmp_key) > 0) { rm -f $tmp_key }
        if (len(tmp_pub) > 0) { rm -f $tmp_pub }
      }

      var project_id = $(curl -fsSL --max-time 15 --retry 5 --retry-delay 2 --retry-connrefused \
        -H 'Metadata-Flavor: Google' "$METADATA_URL/project/project-id")

      var token_resp = null
      curl -fsSL --max-time 15 --retry 5 --retry-delay 2 --retry-connrefused \
        -H 'Metadata-Flavor: Google' "$METADATA_URL/instance/service-accounts/default/token" \
        | json read (&token_resp)
      var access_token = token_resp.access_token

      var secret_url = "https://secretmanager.googleapis.com/v1/projects/$project_id/secrets/$SECRET_NAME/versions/latest:access"
      var secret_resp = null
      curl -fsSL --max-time 15 --retry 5 --retry-delay 2 --retry-connrefused \
        -H "Authorization: Bearer $access_token" $secret_url \
        | json read (&secret_resp)
      var encoded_key = secret_resp.payload.data

      install -d -m 0755 /etc/ssh
      setvar tmp_key = $(mktemp /etc/ssh/.ssh_host_ed25519_key.XXXXXX)
      chmod 0600 $tmp_key
      write -- $encoded_key | base64 -d > $tmp_key
      mv $tmp_key $KEY_PATH
      setvar tmp_key = ""

      setvar tmp_pub = $(mktemp /etc/ssh/.ssh_host_ed25519_key.pub.XXXXXX)
      chmod 0644 $tmp_pub
      ssh-keygen -y -f $KEY_PATH > $tmp_pub
      mv $tmp_pub "$KEY_PATH.pub"
      setvar tmp_pub = ""

      # Reboot so agenix activates secrets using the fetched host key on next boot.
      systemctl --no-block reboot
    '';
  };
in
{
  imports = [
    "${modulesPath}/virtualisation/google-compute-image.nix"
  ];

  virtualisation.googleComputeImage.efi = true;

  # Use a dedicated host key separate from the physical SBC so cloud and LAN
  # credentials remain isolated.
  age.rekey = {
    hostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHYebLgNpLSzK7TDGnm0d86wOMFTAynw6biTXMPe4Kt6";
    # Overrides the hostname-based default in nixos/security/agenix.nix.
    localStorageDir = lib.mkForce ../../secrets/rekeyed/hosts/torii-chan-gcp;
  };

  my.services.gateway = {
    wanInterface = "eth0";
    # Keep heartbeat disabled so the GCP standby never refreshes SBC failover liveness.
    heartbeat.enable = false;
    metrics.enable = true;
  };

  # Match OpenTofu instance metadata (enable-oslogin = FALSE).
  security.googleOsLogin.enable = lib.mkForce false;

  # Prevent sshd-keygen from generating a random host key before gcp-fetch-host-key runs.
  services.openssh = {
    generateHostKeys = false;
    hostKeys = [
      {
        path = "/etc/ssh/ssh_host_ed25519_key";
        type = "ed25519";
      }
    ];
  };

  networking.useDHCP = lib.mkDefault true;

  zramSwap.enable = false;
  swapDevices = [
    {
      device = "/swapfile";
      size = 2048;
    }
  ];
  boot.kernel.sysctl."vm.swappiness" = 10;

  systemd.services.gcp-fetch-host-key = {
    description = "Fetch torii-chan SSH host key from GCP Secret Manager on first boot";
    # Run before sshd-keygen/sshd so sshd does not generate a random host key first.
    before = [
      "sshd-keygen.service"
      "sshd.service"
    ];
    after = [ "network-online.target" ];
    wants = [ "network-online.target" ];
    wantedBy = [ "multi-user.target" ];
    unitConfig = {
      ConditionPathExists = "!/etc/ssh/ssh_host_ed25519_key";
      StartLimitBurst = 3;
      StartLimitIntervalSec = 600;
    };
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = lib.getExe gcpFetchHostKey;
      TimeoutStartSec = "5min";
      Restart = "on-failure";
      RestartSec = "10s";
      ProtectHome = true;
      PrivateTmp = true;
      RestrictSUIDSGID = true;
    };
  };
}
