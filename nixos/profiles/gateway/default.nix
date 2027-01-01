{ lib, ... }:

{
  config = {
    my = {
      services.gateway.enable = lib.mkDefault true;
      services.emergencySsh.enable = lib.mkDefault true;
    };
  };
}
