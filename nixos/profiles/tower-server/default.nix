{ lib, ... }:

{
  imports = [
    ../../services/discord-bridge
    ../../services/minecraft
  ];

  config = {
    my = {
      user.extraGroups = [
        "video"
        "render"
      ];

      hardware.pc-tools.enable = lib.mkDefault true;

      networking.nebula.extraInbound = [
        {
          port = 22;
          group = "admin";
        }
      ];

      services = {
        emergencySsh.enable = lib.mkDefault true;
        ssh = {
          enable = lib.mkDefault true;
          openFirewall = lib.mkDefault false;
        };
      };
    };
  };
}
