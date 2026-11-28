terraform {
  required_version = ">= 1.6.0"

  # Configured via untracked backend.hcl (-backend-config=backend.hcl).
  backend "gcs" {}

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0, < 7.0"
    }
  }
}

provider "google" {
  project = var.gcp_project_id
  region  = var.gcp_region
  zone    = var.gcp_zone
}
