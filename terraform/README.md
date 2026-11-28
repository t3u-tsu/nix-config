# Cloud Failover Infrastructure (`terraform/`)

OpenTofu (`tofu`) configuration for the on-demand Google Cloud failover gateway (`torii-chan-gcp`) in Osaka (`asia-northeast2`).

State files and local variable files are excluded by [.gitignore](.gitignore).

## Resources

| Resource | Purpose |
| :--- | :--- |
| `google_project_service.apis` | Enables Compute Engine, Cloud Storage, and Secret Manager APIs |
| `google_service_account.failover` | Dedicated identity for the failover VM (`torii-chan-gcp`) |
| `google_secret_manager_secret.host_key` | Holds the SSH host key (`torii-chan-ssh-host-key`), populated out-of-band via `gcloud` |
| `google_secret_manager_secret_iam_member.host_key_accessor` | Grants `roles/secretmanager.secretAccessor` exclusively to the failover service account |
| `google_storage_bucket.images` | Staging bucket for NixOS GCE image tarballs with a 1-day auto-delete lifecycle rule |
| `google_compute_instance.failover` | Standby `e2-micro` VM (`TERMINATED` when idle, `pd-standard` 10 GiB, `STANDARD` network tier) |
| `google_compute_firewall.allow_nebula` | Allows UDP `4242` from `0.0.0.0/0` to `torii-chan-gateway` |
| `google_compute_firewall.allow_minecraft` | Allows TCP `25565` from `0.0.0.0/0` to `torii-chan-gateway` |

## Cost Profile

While the VM remains `TERMINATED` on standby, only the 10 GiB `pd-standard` boot disk incurs charges (~$0.52/month in `asia-northeast2`). Image staging tarballs expire after 1 day, and no static IP address is reserved.

## Workflow

1. Create a local `terraform.tfvars` (gitignored) with `gcp_project_id = "<your-project-id>"`.
2. Apply base infrastructure without `boot_image` to provision APIs, the service account, Secret Manager, the staging bucket, and firewall rules:

```sh
tofu init
tofu apply
```

3. Upload the SSH host key version out-of-band via `gcloud secrets versions add torii-chan-ssh-host-key --data-file=...`, then build and import the NixOS GCE image (`torii-chan-gcp-YYYYMMDD-HHMMSS`).
4. Set `boot_image = "torii-chan-gcp-YYYYMMDD-HHMMSS"` in `terraform.tfvars` and run `tofu apply` to create (or replace) the standby VM in `TERMINATED` state.

## References

- Network topology: [docs/architecture/network-topology.md](../docs/architecture/network-topology.md)
- Gateway host configuration: [hosts/torii-chan/README.md](../hosts/torii-chan/README.md)
