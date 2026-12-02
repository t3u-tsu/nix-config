variable "gcp_project_id" {
  description = "Google Cloud project ID for failover resources."
  type        = string
}

variable "gcp_region" {
  description = "Primary Google Cloud region."
  type        = string
  default     = "asia-northeast2"

  validation {
    condition     = can(regex("^[a-z]+(-[a-z]+)+[0-9]+$", var.gcp_region))
    error_message = "must be a GCP region ID such as asia-northeast2."
  }
}

variable "gcp_zone" {
  description = "Compute Engine zone for the failover VM."
  type        = string
  default     = "asia-northeast2-a"

  validation {
    condition     = can(regex("^[a-z]+(-[a-z]+)+[0-9]+-[a-z]$", var.gcp_zone))
    error_message = "must be a GCP zone ID such as asia-northeast2-a."
  }
}

variable "instance_name" {
  description = "Name of the failover VM and its dedicated service account ID."
  type        = string
  default     = "torii-chan-gcp"

  validation {
    condition     = can(regex("^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", var.instance_name))
    error_message = "must be 1-63 lowercase letters, digits, or hyphens; start with a letter and end with a letter or digit."
  }
}

variable "boot_disk_size_gb" {
  description = "Size of the pd-standard boot disk in GiB."
  type        = number
  default     = 10

  validation {
    condition     = var.boot_disk_size_gb >= 10
    error_message = "must be at least 10 GiB."
  }
}

variable "boot_image" {
  description = "Versioned GCE custom image name (e.g. torii-chan-gcp-YYYYMMDD-HHMMSS). Leave null during initial base-infrastructure apply."
  type        = string
  default     = null
}
