variable "gcp_project_id" {
  description = "Google Cloud project ID for failover resources."
  type        = string
}

variable "gcp_region" {
  description = "Primary Google Cloud region."
  type        = string
  default     = "asia-northeast2"
}

variable "gcp_zone" {
  description = "Compute Engine zone for the failover VM."
  type        = string
  default     = "asia-northeast2-a"
}

variable "instance_name" {
  description = "Name of the failover VM and its dedicated service account ID."
  type        = string
  default     = "torii-chan-gcp"
}

variable "boot_disk_size_gb" {
  description = "Size of the pd-standard boot disk in GiB."
  type        = number
  default     = 10
}

variable "boot_image" {
  description = "Versioned GCE custom image name (e.g. torii-chan-gcp-YYYYMMDD-HHMMSS). Leave null during initial base-infrastructure apply."
  type        = string
  default     = null
}
