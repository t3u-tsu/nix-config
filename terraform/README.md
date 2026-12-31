# Cloud Failover Infrastructure (`terraform/`)

OpenTofu (`tofu`) configuration for the on-demand Google Cloud failover gateway (`torii-chan-gcp`) in Osaka (`asia-northeast2`).

Remote state is stored in a GCS bucket configured through a local `backend.hcl`. Local state files, `backend.hcl`, and `terraform.tfvars` are excluded by [.gitignore](.gitignore).

## Resources

| Resource | Purpose |
| :--- | :--- |
| `google_project_service.apis` | Enables Compute Engine, Cloud Storage, and Secret Manager APIs |
| `google_service_account.failover` | Dedicated identity for the failover VM (`torii-chan-gcp`) |
| `google_service_account.watcher` | Dedicated identity for the Cloudflare Worker auto-failover watcher (`torii-chan-watcher`, key created out-of-band via `gcloud`) |
| `google_project_iam_custom_role.vm_power_controller` | Custom IAM role (`toriiChanVmPowerController`) granting `compute.instances.{get,start,stop}` |
| `google_project_iam_member.watcher_power` | Binds `toriiChanVmPowerController` to the watcher service account |
| `google_secret_manager_secret.host_key` | Holds the SSH host key (`torii-chan-ssh-host-key`), populated out-of-band via `gcloud` |
| `google_secret_manager_secret_iam_member.host_key_accessor` | Grants `roles/secretmanager.secretAccessor` exclusively to the failover service account |
| `google_storage_bucket.images` | Staging bucket for NixOS GCE image tarballs with a 1-day auto-delete lifecycle rule and `soft_delete_policy` disabled (`retention_duration_seconds = 0`) |
| `google_compute_network.vpc` | Dedicated custom VPC (`auto_create_subnetworks = false`) replacing the default network |
| `google_compute_subnetwork.subnet` | Single subnet in `var.gcp_region` for the failover VM |
| `google_compute_instance.failover` | Standby `e2-micro` VM (`TERMINATED` when idle, `pd-standard` 10 GiB, `STANDARD` network tier, ephemeral external IP, serial port disabled, project-wide SSH keys blocked) |
| `google_compute_firewall.deny_ingress` | Explicit ingress deny-all rule (priority 1000) on the custom VPC |
| `google_compute_firewall.gateway` | `for_each` firewall rules (priority 900) allowing UDP `4242` (`nebula`) and TCP `25565` (`minecraft`) from `0.0.0.0/0` to `torii-chan-gateway` |

## Cost Profile

While the VM remains `TERMINATED` on standby, only the 10 GiB `pd-standard` boot disk incurs charges (~$0.52/month in `asia-northeast2`). Image staging tarballs expire after 1 day with soft-delete disabled (`retention_duration_seconds = 0`), and no static IP address, Cloud NAT, or custom image is retained. The custom VPC, subnet, and firewall rules add no charge.

## Workflow

1. Create local `backend.hcl` (GCS state bucket) and `terraform.tfvars` (`gcp_project_id = "<your-project-id>"`).
2. Apply base infrastructure without `boot_image` to provision APIs, the service account, Secret Manager, the staging bucket, the custom VPC/subnet, and firewall rules:

```sh
tofu init -backend-config=backend.hcl
tofu apply
```

3. Upload the dedicated `torii-chan-gcp` SSH host key version out-of-band via `gcloud secrets versions add torii-chan-ssh-host-key --data-file=...` and rekey secrets (`just secret rekey`).
4. Run `just gcp deploy-image` to build and upload the NixOS GCE image, create or replace the standby VM via OpenTofu, and delete temporary staging artifacts. Any apply that recreates the VM must go through `just gcp deploy-image` rather than manual `boot_image` edits.

> [!WARNING]
> Leaving `boot_image = null` evaluates `count = 0` on `google_compute_instance.failover` and deletes the standby VM on `tofu apply`. Run day-2 applies through `just gcp deploy-image`, or keep `boot_image` explicitly set in `terraform.tfvars` when running `tofu apply` manually.

## References

- GCP failover runbook: [docs/operations/gcp-failover.md](../docs/operations/gcp-failover.md)
- Network topology: [docs/architecture/network.md](../docs/architecture/network.md)
- Gateway host configuration: [hosts/torii-chan-gcp/](../hosts/torii-chan-gcp/) and [hosts/torii-chan-sbc/](../hosts/torii-chan-sbc/)
- Auto-failover Cloudflare Worker: [workers/gcp-failover/README.md](../workers/gcp-failover/README.md)
