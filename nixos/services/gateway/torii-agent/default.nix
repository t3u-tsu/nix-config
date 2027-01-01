{
  lib,
  buildGoModule,
}:

buildGoModule {
  pname = "torii-agent";
  version = "0.1.0";

  src = ./src;

  vendorHash = null;

  meta = {
    description = "Persistent WebSocket agent for Torii-chan real-time failover and host metrics";
    platforms = lib.platforms.linux;
    mainProgram = "torii-agent";
  };
}
