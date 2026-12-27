let
  defaultUser = "t3u";
  nebulaPrefix = "10.0.0";

  hosts = {
    shosoin-tan = {
      system = "x86_64-linux";
      profile = "tower-server";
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
      nebula = {
        octet = 3;
        groups = [ "mgmt" ];
      };
    };
    sando-kun = {
      system = "x86_64-linux";
      profile = "tower-server";
      nebula = {
        octet = 2;
        groups = [ "mgmt" ];
      };
    };
    BrokenPC = {
      system = "x86_64-linux";
      profile = "desktop";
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
          isSbc = true;
          extraModules = [
            ../hosts/torii-chan/sbc.nix
            ../hosts/torii-chan/fs-hdd.nix
          ];
        };
        sd = {
          system = "aarch64-linux";
          deployMode = "ssh";
          isSbc = true;
          extraModules = [
            ../hosts/torii-chan/sbc.nix
            ../hosts/torii-chan/fs-sd.nix
          ];
        };
        gcp = {
          system = "x86_64-linux";
          deployMode = "gcp-image";
          extraModules = [
            ../hosts/torii-chan/gcp.nix
          ];
        };
      };
    };
  };

  nebulaNodes = builtins.mapAttrs (
    _: host:
    host.nebula
    // {
      ip = "${nebulaPrefix}.${toString host.nebula.octet}";
    }
  ) hosts;

  nebula = {
    prefix = nebulaPrefix;
    subnet = "${nebulaPrefix}.0/24";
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
      isSbc = merged.isSbc or false;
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
        target = "${entry.username}@${nebula.nodes.${entry.hostName}.ip}";
        extra =
          if entry.isSbc then
            [
              "--option"
              "sandbox"
              "false"
              "--option"
              "filter-syscalls"
              "false"
            ]
          else
            [ ];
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
