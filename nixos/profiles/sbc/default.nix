_: {
  config = {
    swapDevices = [
      {
        device = "/var/lib/swapfile";
        size = 4096;
      }
    ];

    boot.kernel.sysctl = {
      "vm.swappiness" = 10;
    };
  };
}
