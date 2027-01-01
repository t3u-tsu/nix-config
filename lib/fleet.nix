let
  defaultUser = "t3u";
  nebulaPrefix = "10.115";

  adminAuthorizedKeys = [
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB3QNRSxPauISsWs7nob0tXfxjTsMpBEIYIjasRD9bpT t3u@BrokenPC"
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDcgVKvJVkA7KBmdO7ogwb5v9f1qUGOCiKu1CHpOLjYU t3u@x1c7"
  ];

  hosts = {
    shosoin-tan = {
      system = "x86_64-linux";
      profile = "tower-server";
      sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIC2/G7hPzedL0Tzr35StyOaZZjwBZMFuhIeAbwFxf5HF";
      nebula = {
        block = 70;
        octet = 3;
        groups = [
          "backup-client"
          "minecraft"
        ];
      };
    };
    kagutsuchi-sama = {
      system = "x86_64-linux";
      profile = "tower-server";
      sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJVL9zWhWDBJNs7J14zAD+FHK5sHOcaFSP8p8EFaY1CI";
      nebula = {
        block = 70;
        octet = 2;
        groups = [ "backup-target" ];
      };
    };
    komainu-kun = {
      system = "x86_64-linux";
      profile = "tower-server";
      sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAMe7717AIRVTyKqmOBy3Vl7Hv+t1W8mDCPgsz48HVcj";
      nebula = {
        block = 70;
        octet = 1;
        groups = [ ];
      };
    };
    BrokenPC = {
      system = "x86_64-linux";
      profile = "desktop";
      sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEI2kHd047FDJgmNaLSiCM0m2ZrXFnGsTa21n9i0q9lE";
      nebula = {
        block = 100;
        octet = 1;
        groups = [ "admin" ];
      };
    };
    x1c7 = {
      system = "x86_64-linux";
      profile = "desktop";
      sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDEWwvK68f2ofCLbl6W1v5O7dL5Xe9YGhK7HS5aX+2rZ";
      nebula = {
        block = 100;
        octet = 2;
        groups = [ "admin" ];
      };
    };

    torii-chan-sbc = {
      profile = "gateway";
      sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIODzxyWE9uLqb2HNTmzvVUgo0s4GCMewp/XjloXXU469";
      nebula = {
        block = 64;
        octet = 1;
        groups = [ "gateway" ];
        endpoint = "torii-chan-sbc.t3u.uk:4242";
      };
      variants = {
        sd-installer = {
          system = "aarch64-linux";
          deployMode = "installer";
          extraModules = [
            ../hosts/torii-chan-sbc/sd-installer.nix
            ../hosts/torii-chan-sbc/sbc.nix
            ../hosts/torii-chan-sbc/fs-sd.nix
          ];
        };
        hdd = {
          system = "aarch64-linux";
          deployMode = "ssh";
          extraModules = [
            ../hosts/torii-chan-sbc/sbc.nix
            ../hosts/torii-chan-sbc/fs-hdd.nix
          ];
        };
        sd = {
          system = "aarch64-linux";
          deployMode = "ssh";
          extraModules = [
            ../hosts/torii-chan-sbc/sbc.nix
            ../hosts/torii-chan-sbc/fs-sd.nix
          ];
        };
      };
    };

    torii-chan-gcp = {
      system = "x86_64-linux";
      profile = "gateway";
      deployMode = "gcp-image";
      sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHYebLgNpLSzK7TDGnm0d86wOMFTAynw6biTXMPe4Kt6";
      nebula = {
        block = 64;
        octet = 2;
        groups = [ "gateway" ];
        endpoint = "torii-chan-gcp.t3u.uk:4242";
      };
    };
  };

  allowedNebulaGroups = [
    "admin"
    "gateway"
    "backup-target"
    "backup-client"
    "minecraft"
  ];

  nebulaHostNames = builtins.filter (name: hosts.${name} ? nebula) (builtins.attrNames hosts);

  nebulaNodes = builtins.listToAttrs (
    map (name: {
      inherit name;
      value = hosts.${name}.nebula // {
        ip = "${nebulaPrefix}.${toString hosts.${name}.nebula.block}.${
          toString hosts.${name}.nebula.octet
        }";
      };
    }) nebulaHostNames
  );

  nebulaNodeList = builtins.attrValues nebulaNodes;

  nebulaAddressingValid = builtins.all (
    node:
    builtins.isInt node.block
    && node.block >= 64
    && node.block <= 127
    && builtins.isInt node.octet
    && node.octet >= 1
    && node.octet <= 254
  ) nebulaNodeList;

  nebulaIps = map (node: node.ip) nebulaNodeList;

  nebulaIpsUnique =
    builtins.length nebulaIps == builtins.length (
      builtins.attrNames (
        builtins.listToAttrs (
          map (ip: {
            name = ip;
            value = true;
          }) nebulaIps
        )
      )
    );

  nebulaGroupsValid = builtins.all (
    node: builtins.all (group: builtins.elem group allowedNebulaGroups) node.groups
  ) nebulaNodeList;

  nebulaDomain = "internal";
  nebulaGatewayAlias = "torii-chan";
  nebulaLighthouses = [
    "torii-chan-sbc"
    "torii-chan-gcp"
  ];

  nebulaGatewayAliasValid = !(nebulaNodes ? ${nebulaGatewayAlias});

  nebulaLighthousesValid = builtins.all (
    name:
    nebulaNodes ? ${name}
    && nebulaNodes.${name} ? endpoint
    && builtins.isString nebulaNodes.${name}.endpoint
    && nebulaNodes.${name}.endpoint != ""
  ) nebulaLighthouses;

  nebula = {
    prefix = nebulaPrefix;
    subnet = "${nebulaPrefix}.64.0/18";
    domain = nebulaDomain;
    gatewayAlias = nebulaGatewayAlias;
    lighthouses = nebulaLighthouses;
    lighthouseIps = map (name: nebulaNodes.${name}.ip) nebulaLighthouses;
    lighthouseEndpoints = builtins.listToAttrs (
      map (name: {
        name = nebulaNodes.${name}.ip;
        value = [ nebulaNodes.${name}.endpoint ];
      }) nebulaLighthouses
    );
    nodes = nebulaNodes;
    fleet = builtins.attrValues (builtins.mapAttrs (name: info: info // { inherit name; }) nebulaNodes);
  };

  hostOrder = [
    "shosoin-tan"
    "kagutsuchi-sama"
    "komainu-kun"
    "BrokenPC"
    "x1c7"
    "torii-chan-sbc"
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
        cfTarget = "${entry.hostName}-cf";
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
assert
  nebulaAddressingValid || throw "lib/fleet.nix: Nebula block must be in 64..127 and octet in 1..254";
assert nebulaIpsUnique || throw "lib/fleet.nix: Nebula node IPs must be unique";
assert
  nebulaGroupsValid || throw "lib/fleet.nix: Nebula node groups must be in allowedNebulaGroups";
assert
  nebulaLighthousesValid
  || throw "lib/fleet.nix: every Nebula lighthouse must exist in nebulaNodes with an endpoint";
assert
  nebulaGatewayAliasValid
  || throw "lib/fleet.nix: Nebula gatewayAlias must not collide with any node name in nebulaNodes";
{
  inherit
    adminAuthorizedKeys
    defaultUser
    hosts
    nebula
    ;
  hostNames = hostOrder;
  deploy = {
    order = deployOrder;
    targets = deployTargets;
  };
}
