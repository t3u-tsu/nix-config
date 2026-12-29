let
  defaultUser = "t3u";
  nebulaPrefix = "10.0.0";

  hosts = {
    shosoin-tan = {
      system = "x86_64-linux";
      profile = "tower-server";
      sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIC2/G7hPzedL0Tzr35StyOaZZjwBZMFuhIeAbwFxf5HF";
      nebula = {
        octet = 4;
        groups = [
          "mgmt"
          "app"
        ];
      };
    };
    kagutsuchi-sama = {
      system = "x86_64-linux";
      profile = "tower-server";
      sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJVL9zWhWDBJNs7J14zAD+FHK5sHOcaFSP8p8EFaY1CI";
      nebula = {
        octet = 3;
        groups = [ "mgmt" ];
      };
    };
    sando-kun = {
      system = "x86_64-linux";
      profile = "tower-server";
      sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAMe7717AIRVTyKqmOBy3Vl7Hv+t1W8mDCPgsz48HVcj";
      nebula = {
        octet = 2;
        groups = [ "mgmt" ];
      };
    };
    BrokenPC = {
      system = "x86_64-linux";
      profile = "desktop";
      sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEI2kHd047FDJgmNaLSiCM0m2ZrXFnGsTa21n9i0q9lE";
      nebula = {
        octet = 100;
        groups = [
          "mgmt"
          "app"
        ];
      };
    };
    x1c7 = {
      system = "x86_64-linux";
      profile = "desktop";
      sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDEWwvK68f2ofCLbl6W1v5O7dL5Xe9YGhK7HS5aX+2rZ";
      nebula = {
        octet = 101;
        groups = [
          "mgmt"
          "app"
        ];
      };
    };

    torii-chan = {
      profile = "gateway";
      sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIODzxyWE9uLqb2HNTmzvVUgo0s4GCMewp/XjloXXU469";
      emergencySshHost = "torii-chan-sbc.099102.xyz";
      nebula = {
        octet = 1;
        groups = [ "mgmt" ];
      };
      variants = {
        sd-installer = {
          system = "aarch64-linux";
          deployMode = "installer";
          extraModules = [
            ../hosts/torii-chan/sd-installer.nix
            ../hosts/torii-chan/sbc.nix
            ../hosts/torii-chan/fs-sd.nix
          ];
        };
        hdd = {
          system = "aarch64-linux";
          deployMode = "ssh";
          extraModules = [
            ../hosts/torii-chan/sbc.nix
            ../hosts/torii-chan/fs-hdd.nix
          ];
        };
        sd = {
          system = "aarch64-linux";
          deployMode = "ssh";
          extraModules = [
            ../hosts/torii-chan/sbc.nix
            ../hosts/torii-chan/fs-sd.nix
          ];
        };
      };
    };

    torii-chan-gcp = {
      system = "x86_64-linux";
      profile = "gateway";
      deployMode = "gcp-image";
      sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHYebLgNpLSzK7TDGnm0d86wOMFTAynw6biTXMPe4Kt6";
    };
  };

  nebulaHostNames = builtins.filter (name: hosts.${name} ? nebula) (builtins.attrNames hosts);

  nebulaNodes = builtins.listToAttrs (
    map (name: {
      inherit name;
      value = hosts.${name}.nebula // {
        ip = "${nebulaPrefix}.${toString hosts.${name}.nebula.octet}";
      };
    }) nebulaHostNames
  );

  nebulaDomain = "internal";
  nebulaLighthouses = [ "torii-chan" ];

  nebula = {
    prefix = nebulaPrefix;
    subnet = "${nebulaPrefix}.0/24";
    domain = nebulaDomain;
    lighthouses = nebulaLighthouses;
    lighthouseIps = map (name: nebulaNodes.${name}.ip) nebulaLighthouses;
    nodes = nebulaNodes;
    fleet = builtins.attrValues (builtins.mapAttrs (name: info: info // { inherit name; }) nebulaNodes);
  };

  hostOrder = [
    "shosoin-tan"
    "kagutsuchi-sama"
    "sando-kun"
    "BrokenPC"
    "x1c7"
    "torii-chan"
    "torii-chan-gcp"
  ];

  hostOrderUnique = builtins.attrNames (
    builtins.listToAttrs (
      map (name: {
        inherit name;
        value = true;
      }) hostOrder
    )
  );

  hostOrderValid =
    builtins.length hostOrder == builtins.length hostOrderUnique
    && hostOrderUnique == builtins.attrNames hosts;

  mkDeployMode = profile: if profile == "desktop" then "local" else "ssh";

  mkConfigName =
    hostName: variantName: if variantName == null then hostName else "${hostName}-${variantName}";

  mkConfigEntry =
    hostName: host: variantName: variant:
    let
      merged = host // variant;
      configName = mkConfigName hostName variantName;
    in
    {
      inherit configName hostName;
      inherit (merged) system;
      deployMode = merged.deployMode or (mkDeployMode merged.profile);
      username = merged.username or defaultUser;
    };

  hostConfigEntries =
    hostName:
    let
      host = hosts.${hostName};
    in
    if host ? variants then
      map (variantName: mkConfigEntry hostName host variantName host.variants.${variantName}) (
        builtins.attrNames host.variants
      )
    else
      [ (mkConfigEntry hostName host null { }) ];

  configEntries = builtins.concatMap hostConfigEntries hostOrder;

  mkTarget =
    entry:
    let
      name = entry.configName;
    in
    if entry.deployMode == "ssh" then
      {
        mode = "ssh";
        inherit (entry) system;
        target = "${entry.username}@${entry.hostName}.${nebula.domain}";
        extra = [ ];
      }
    else if entry.deployMode == "gcp-image" then
      {
        mode = "gcp-image";
        reason = "${name} is deployed via 'just gcp deploy-image'";
      }
    else if entry.deployMode == "installer" then
      {
        mode = "installer";
        reason = "${name} is an installer image, not a remote deploy target";
      }
    else if entry.deployMode == "local" then
      {
        mode = "local";
        reason = "${name} is a local machine; use 'just switch' locally";
      }
    else
      throw "unknown deployMode '${entry.deployMode}' for ${name}";

  deployTargets = builtins.listToAttrs (
    map (entry: {
      name = entry.configName;
      value = mkTarget entry;
    }) configEntries
  );

  deployOrder = map (entry: entry.configName) (
    builtins.filter (entry: entry.deployMode == "ssh") configEntries
  );
in
assert hostOrderValid || throw "lib/fleet.nix: hostOrder must match hosts with no duplicates";
{
  inherit defaultUser hosts nebula;
  hostNames = hostOrder;
  deploy = {
    order = deployOrder;
    targets = deployTargets;
  };
}
