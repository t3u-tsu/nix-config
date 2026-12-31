_:

{
  my.networking.nebula = {
    enable = true;
    extraInbound = [
      {
        port = 22;
        group = "admin";
      }
      {
        port = 22;
        group = "backup-client";
      }
    ];
  };
}
