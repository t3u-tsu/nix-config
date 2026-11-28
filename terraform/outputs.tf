output "images_bucket" {
  description = "GCS bucket name used to stage NixOS GCE image tarballs."
  value       = google_storage_bucket.images.name
}

output "host_key_secret_id" {
  description = "Secret Manager secret ID storing the VM SSH host key."
  value       = google_secret_manager_secret.host_key.secret_id
}

output "service_account_email" {
  description = "Dedicated service account email attached to the failover VM."
  value       = google_service_account.failover.email
}

output "watcher_service_account_email" {
  description = "Minimal-privilege service account email used by the Cloudflare Worker failover watcher."
  value       = google_service_account.watcher.email
}

output "instance_name" {
  description = "Name of the failover VM, or null before boot_image is set."
  value       = try(google_compute_instance.failover[0].name, null)
}

output "instance_zone" {
  description = "Zone of the failover VM, or null before boot_image is set."
  value       = try(google_compute_instance.failover[0].zone, null)
}

output "instance_status" {
  description = "Current Compute Engine status of the failover VM, or null before boot_image is set."
  value       = try(google_compute_instance.failover[0].current_status, null)
}

output "instance_public_ip" {
  description = "Ephemeral public IP of the failover VM while running, or null when stopped/uncreated."
  value       = try(google_compute_instance.failover[0].network_interface[0].access_config[0].nat_ip, null)
}
