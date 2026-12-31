_:

{
  my.networking.nebula = {
    enable = true;
    extraInbound = [
      {
        port = 22;
        group = "admin";
      }
      # Minecraft received from the gateway (DNAT forward / return path).
      {
        port = 25565;
        group = "gateway";
      }
    ];
  };
}
