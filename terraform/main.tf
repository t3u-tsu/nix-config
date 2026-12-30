locals {
  gateway_tag = "torii-chan-gateway"
  subnet_cidr = "10.128.0.0/20"

  gateway_firewalls = {
    nebula = {
      protocol = "udp"
      port     = "4242"
    }
    minecraft = {
      protocol = "tcp"
      port     = "25565"
    }
  }
}

resource "google_project_service" "apis" {
  for_each = toset([
    "compute.googleapis.com",
    "storage.googleapis.com",
    "secretmanager.googleapis.com",
  ])

  service            = each.value
  disable_on_destroy = false
}

resource "google_service_account" "failover" {
  account_id   = var.instance_name
  display_name = "torii-chan GCP failover VM"
}

# Service account keys are created out-of-band via gcloud so private keys never enter state.
resource "google_service_account" "watcher" {
  account_id   = "torii-chan-watcher"
  display_name = "torii-chan Cloudflare Worker auto-failover watcher"
}

resource "google_project_iam_custom_role" "vm_power_controller" {
  role_id = "toriiChanVmPowerController"
  title   = "torii-chan VM Power Controller"
  permissions = [
    "compute.instances.get",
    "compute.instances.start",
    "compute.instances.stop",
  ]
}

resource "google_project_iam_member" "watcher_power" {
  project = var.gcp_project_id
  role    = google_project_iam_custom_role.vm_power_controller.name
  member  = "serviceAccount:${google_service_account.watcher.email}"
}

# Secret versions are added out-of-band via gcloud so plaintext never enters state.
resource "google_secret_manager_secret" "host_key" {
  secret_id = "torii-chan-ssh-host-key"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_iam_member" "host_key_accessor" {
  secret_id = google_secret_manager_secret.host_key.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.failover.email}"
}

# force_destroy plus zero-second soft-delete keep the bucket disposable: staged tarballs are ephemeral.
resource "google_storage_bucket" "images" {
  name                        = "${var.gcp_project_id}-nixos-images"
  location                    = upper(var.gcp_region)
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = true

  soft_delete_policy {
    retention_duration_seconds = 0
  }

  lifecycle_rule {
    condition {
      age = 1
    }
    action {
      type = "Delete"
    }
  }

  depends_on = [google_project_service.apis]
}

resource "google_compute_network" "vpc" {
  name                    = "${var.instance_name}-vpc"
  auto_create_subnetworks = false

  depends_on = [google_project_service.apis]
}

resource "google_compute_subnetwork" "subnet" {
  name          = "${var.instance_name}-subnet"
  ip_cidr_range = local.subnet_cidr
  region        = var.gcp_region
  network       = google_compute_network.vpc.id
}

# Defer VM creation until the first NixOS custom image is uploaded.
resource "google_compute_instance" "failover" {
  count = var.boot_image != null ? 1 : 0

  name                      = var.instance_name
  machine_type              = "e2-micro"
  zone                      = var.gcp_zone
  desired_status            = "TERMINATED"
  allow_stopping_for_update = true
  can_ip_forward            = true
  tags                      = [local.gateway_tag]

  boot_disk {
    initialize_params {
      image = var.boot_image
      type  = "pd-standard"
      size  = var.boot_disk_size_gb
    }
  }

  network_interface {
    network    = google_compute_network.vpc.id
    subnetwork = google_compute_subnetwork.subnet.id
    access_config {
      network_tier = "STANDARD"
    }
  }

  service_account {
    email  = google_service_account.failover.email
    scopes = ["cloud-platform"]
  }

  metadata = {
    block-project-ssh-keys = "TRUE"
    enable-oslogin         = "FALSE"
    serial-port-enable     = "FALSE"
  }

  # NixOS GCE images do not ship Microsoft-signed UEFI binaries.
  shielded_instance_config {
    enable_secure_boot          = false
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  # Manual start/stop during failover should not be reverted by subsequent applies.
  lifecycle {
    ignore_changes = [desired_status]
  }

  depends_on = [google_project_service.apis]
}

resource "google_compute_firewall" "deny_ingress" {
  name      = "${var.instance_name}-deny-ingress"
  network   = google_compute_network.vpc.id
  direction = "INGRESS"
  priority  = 1000

  deny {
    protocol = "all"
  }

  source_ranges = ["0.0.0.0/0"]

  depends_on = [google_project_service.apis]
}

resource "google_compute_firewall" "gateway" {
  for_each = local.gateway_firewalls

  name     = "${var.instance_name}-allow-${each.key}"
  network  = google_compute_network.vpc.id
  priority = 900

  allow {
    protocol = each.value.protocol
    ports    = [each.value.port]
  }

  source_ranges = ["0.0.0.0/0"]
  target_tags   = [local.gateway_tag]

  depends_on = [google_project_service.apis]
}

moved {
  from = google_compute_firewall.allow_nebula
  to   = google_compute_firewall.gateway["nebula"]
}

moved {
  from = google_compute_firewall.allow_minecraft
  to   = google_compute_firewall.gateway["minecraft"]
}
