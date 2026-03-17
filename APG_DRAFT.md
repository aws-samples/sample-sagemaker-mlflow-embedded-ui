# Build a unified ML experiment tracking portal with embedded Amazon SageMaker managed MLflow UI

## Summary

Organizations that use Amazon SageMaker with managed MLflow often need to provide their ML teams with a persistent, bookmarkable URL for experiment tracking without requiring each user to have AWS Management Console access or manage short-lived presigned URLs. This is especially relevant for teams that operate an SSO-integrated internal portal where users authenticate once and access multiple AWS services and internal tools from a single entry point.

This pattern deploys a custom React web application with the Amazon SageMaker managed MLflow tracking UI embedded via iframe. A Flask reverse proxy running on Amazon Elastic Compute Cloud (Amazon EC2) authenticates all requests to the SageMaker MLflow endpoint using AWS Signature Version 4 (SigV4) signing, enabling transparent access to both the MLflow UI and REST APIs. The entire infrastructure is provisioned using AWS Cloud Development Kit (AWS CDK) in TypeScript, deploying four stacks: networking (VPC), SageMaker domain, MLflow resources (IAM role and S3 bucket), and the Flask application with an Application Load Balancer (ALB). The serverless MLflow App itself is created via the AWS CLI as part of an automated deployment script.

The solution enables ML platform teams to surface the full MLflow experiment tracking experience — including run comparison, metric visualization, and model registry — through a custom dashboard that can be integrated into existing organizational portals.

## Prerequisites and limitations

### Prerequisites

- An active AWS account
- AWS CLI v2.34.5 or later (required for `create-mlflow-app`, `list-mlflow-apps`, and `describe-mlflow-app` commands)
- Python 3.13 or later installed locally (used by the deployment script to parse JSON outputs)
- AWS CDK v2 installed and bootstrapped in the target account and Region
- Node.js 18.x or later installed locally for CDK deployment
- Python 3.13 installed on the EC2 instance (automated by the setup script)
- Sufficient IAM permissions to create VPCs, EC2 instances, ALBs, SageMaker domains, MLflow Apps, and IAM roles
- An Ubuntu 24.04 LTS AMI available in the target Region (default AMI ID provided for us-east-1)

### Limitations

- The MLflow UI is embedded using an iframe, which depends on the MLflow server not setting restrictive `X-Frame-Options` headers. The proxy strips these headers to enable embedding.
- The pattern deploys the ALB with HTTP (port 80). For production use, you should add HTTPS with an SSL/TLS certificate.
- The Flask proxy runs on a single EC2 instance. For high availability, consider adding an Auto Scaling group.
- The pattern does not include authentication on the ALB. For production, integrate with your organization's SSO provider using an ALB authentication action with Amazon Cognito or an OIDC-compatible identity provider.

### Product versions

- AWS CLI v2.34.5 or later
- AWS CDK v2
- Python 3.13
- Flask 3.1.1
- React 18.2
- Node.js 18.x
- MLflow 3.0.0 (managed by SageMaker)

## Architecture

### Source technology stack

- MLflow accessed via short-lived SageMaker presigned URLs
- Individual users require AWS Management Console access to generate presigned URLs
- No centralized dashboard for experiment tracking

### Target technology stack

- Amazon VPC with public and private subnets across multiple Availability Zones
- Amazon SageMaker domain for user management
- Serverless MLflow App created via AWS CLI (with IAM role and S3 artifacts bucket provisioned by CDK)
- Amazon EC2 instance (Ubuntu 24.04 LTS) running a Flask reverse proxy with SigV4 signing
- React frontend application served by the Flask proxy
- Application Load Balancer (internet-facing) routing HTTP traffic to the EC2 instance
- Amazon S3 buckets for MLflow artifacts and helper scripts
- IAM roles with least-privilege permissions for EC2, Flask proxy, SageMaker execution, and MLflow operations
- VPC endpoints for SageMaker API, STS, S3, CloudWatch, ECR, and KMS

### Target architecture

The following diagram shows the architecture deployed by this pattern:

1. Users access the ALB URL in their browser (or through an SSO-integrated internal portal).
2. The ALB forwards the request to the EC2 instance running the Flask proxy on port 5000.
3. For requests to `/app`, the Flask proxy serves the React frontend build files.
4. The React app loads and renders an iframe pointing to `/mlflow-ui/`.
5. The Flask proxy intercepts `/mlflow-ui/` requests, signs them with SigV4 (service name: `sagemaker`) using temporary credentials obtained by assuming a dedicated IAM role, and forwards them to the serverless MLflow App endpoint (`https://mlflow.sagemaker.<region>.app.aws`). The request includes the `x-sm-mlflow-app-arn` header identifying the specific MLflow App.
6. MLflow REST API calls (e.g., `/api/2.0/mlflow/experiments/search`) are handled by the catch-all proxy route, also signed with SigV4.
7. The proxy rewrites absolute MLflow URLs in HTML responses to relative paths and strips `X-Frame-Options` headers to enable iframe embedding.

```
                    ┌─────────────────────────────────────────────────┐
                    │                    AWS Cloud                     │
                    │                                                  │
  Users ──HTTP──▶  │  ┌─────────┐    ┌──────────────────────────┐    │
                    │  │   ALB   │───▶│   EC2 (Private Subnet)   │    │
                    │  │ (Public)│    │                          │    │
                    │  └─────────┘    │  ┌────────────────────┐  │    │
                    │                 │  │   Flask Proxy       │  │    │
                    │                 │  │   (SigV4 Signing)   │──┼────┼──▶ Serverless
                    │                 │  └────────────────────┘  │    │    MLflow App
                    │                 │  ┌────────────────────┐  │    │    (mlflow.sagemaker.
                    │                 │  │   React Frontend   │  │    │     <region>.app.aws)
                    │                 │  │   (Static Build)   │  │    │
                    │                 │  └────────────────────┘  │    │
                    │                 └──────────────────────────┘    │
                    │                                                  │
                    │  ┌──────────────┐  ┌─────────────────────────┐  │
                    │  │  SageMaker   │  │   S3 Buckets            │  │
                    │  │  Domain      │  │   - MLflow Artifacts    │  │
                    │  │              │  │   - Helper Scripts      │  │
                    │  └──────────────┘  └─────────────────────────┘  │
                    │                                                  │
                    │  ┌──────────────┐                                │
                    │  │  Serverless  │                                │
                    │  │  MLflow App  │                                │
                    │  │  (AWS CLI)   │                                │
                    │  └──────────────┘                                │
                    └─────────────────────────────────────────────────┘
```

### Automation and scale

- The entire infrastructure is deployed using a single `deploy.sh` script that orchestrates CDK stack deployment and serverless MLflow App creation via AWS CLI.
- The deployment script deploys three CDK stacks (networking, SageMaker domain, MLflow resources), then creates the serverless MLflow App via `aws sagemaker create-mlflow-app`, and finally deploys the Flask App stack with the MLflow App ARN passed as CDK context.
- EC2 user data automates the installation of dependencies, downloading of application files from S3, and configuring the systemd service.
- A Lambda-backed custom resource handles cleanup of SageMaker-created EFS file systems, orphaned network interfaces (ENIs), and security groups during stack deletion.
- A `cleanup.sh` script automates teardown: it destroys CDK stacks in the correct order and deletes the serverless MLflow App via AWS CLI.
- For scaling, you can replace the single EC2 instance with an Auto Scaling group behind the ALB.

## AWS services

- **AWS Cloud Development Kit (AWS CDK)** helps you define cloud infrastructure in code and provision it through AWS CloudFormation. This pattern uses CDK in TypeScript to deploy four stacks.
- **Amazon Elastic Compute Cloud (Amazon EC2)** provides scalable computing capacity. This pattern uses an EC2 instance to run the Flask reverse proxy and serve the React frontend.
- **Elastic Load Balancing (Application Load Balancer)** distributes incoming HTTP traffic to the EC2 instance. The ALB provides a stable, public-facing URL for the portal.
- **Amazon SageMaker** provides the serverless MLflow App that stores experiment runs, metrics, parameters, and artifacts. The MLflow App is created via the AWS CLI (`aws sagemaker create-mlflow-app`) with an IAM role and S3 artifacts bucket provisioned by CDK.
- **Amazon Simple Storage Service (Amazon S3)** stores MLflow artifacts (models, datasets) and the helper scripts deployed to the EC2 instance.
- **Amazon Virtual Private Cloud (Amazon VPC)** provides the isolated network environment with public subnets for the ALB and private subnets for the EC2 instance and SageMaker domain.
- **AWS Identity and Access Management (IAM)** manages access with least-privilege roles for the EC2 instance, Flask proxy (SigV4 signing), SageMaker execution, and MLflow App operations.
- **AWS Systems Manager** provides Session Manager access to the EC2 instance for management without SSH keys.

## Other tools

- **Flask** is a Python web framework used to build the reverse proxy that signs requests with SigV4 and forwards them to the serverless MLflow App endpoint.
- **React** is a JavaScript library used to build the frontend dashboard that embeds the MLflow UI in an iframe.
- **Gunicorn** is a Python WSGI HTTP server used to serve the Flask application in production.
- **Boto3** is the AWS SDK for Python, used to assume IAM roles and generate SigV4 signatures.

## Code repository

The code for this pattern is available in the GitHub repository: `sample-sagemaker-mlflow-rest-apis`

## Best practices

- The IAM roles used in this solution follow the principle of least privilege. The Flask proxy assumes a dedicated role (`FlaskMlflowRole`) with permissions scoped to the specific MLflow App ARN.
- The EC2 instance is deployed in a private subnet with no direct internet access. Outbound traffic goes through a NAT gateway.
- The S3 buckets use block public access, SSL enforcement, and versioning.
- The proxy validates all upstream URLs to prevent server-side request forgery (SSRF) by checking that requests target only the expected SageMaker MLflow domain (`mlflow.sagemaker.<region>.app.aws`).
- VPC endpoints reduce NAT gateway costs and improve security for AWS service calls.
- The SigV4 signing uses the `sagemaker` service name and includes the `x-sm-mlflow-app-arn` header to identify the target MLflow App.

## Epics

### Deploy the full infrastructure

| Task | Description | Skills required |
|------|-------------|-----------------|
| Clone the repository | Clone the `sample-sagemaker-mlflow-rest-apis` repository to your local machine. Run `npm install` to install CDK dependencies. | DevOps engineer |
| Configure the environment | Set your AWS account ID and Region as environment variables: `export CDK_DEFAULT_ACCOUNT=<your-account-id>` and `export CDK_DEFAULT_REGION=<your-region>`. Ensure AWS CDK is bootstrapped in the target account and Region by running `cdk bootstrap`. | DevOps engineer |
| Pre-build the React frontend | Navigate to `helpers/frontend/` and run `npm install && npm run build`. This creates the production build locally. The build files are uploaded to S3 as part of the CDK deployment — no build step is needed on the EC2 instance. | DevOps engineer |
| Run the deployment script | Run `bash deploy.sh` from the project root. This single script: (1) deploys the networking, SageMaker domain, and MLflow resources stacks via CDK, (2) creates the serverless MLflow App via `aws sagemaker create-mlflow-app` using the IAM role and S3 bucket from the MLflow stack outputs, and (3) deploys the Flask App stack with the MLflow App ARN passed as CDK context. Note the ALB URL from the output. | DevOps engineer |
| Set up the application on EC2 | Connect to the EC2 instance using AWS Systems Manager Session Manager. Run: `sudo bash /root/install_python13.sh` to install Python 3.13, then `sudo bash /root/setup_mlflow_proxy_app.sh` to create the virtual environment, install dependencies, and start the `mlflowproxy` systemd service. | DevOps engineer |
| Verify the deployment | Open the ALB URL in your browser. You should be redirected from `/` to `/app`, which shows the React dashboard with the MLflow UI embedded in an iframe. Verify the health endpoint: `curl http://<ALB-URL>/health` should return `{"status": "healthy"}`. | DevOps engineer |

### Test MLflow experiment tracking through the portal

| Task | Description | Skills required |
|------|-------------|-----------------|
| Create an experiment | Use the MLflow REST API through the ALB to create an experiment: `curl -X POST http://<ALB-URL>/api/2.0/mlflow/experiments/create -H "Content-Type: application/json" -d '{"name": "my-first-experiment"}'`. Note the experiment ID from the response. | ML engineer |
| Create and log a run | Create a run: `curl -X POST http://<ALB-URL>/api/2.0/mlflow/runs/create -H "Content-Type: application/json" -d '{"experiment_id": "<ID>", "run_name": "training-run-1"}'`. Log metrics and parameters using the `/api/2.0/mlflow/runs/log-metric` and `/api/2.0/mlflow/runs/log-parameter` endpoints. | ML engineer |
| Verify in the dashboard | Refresh the React dashboard in your browser. The MLflow UI in the iframe should display the experiment, runs, metrics, and parameters you just created. | ML engineer |

### Clean up resources

| Task | Description | Skills required |
|------|-------------|-----------------|
| Run the cleanup script | Run `bash cleanup.sh` from the project root. This script: (1) destroys the Flask App stack, (2) deletes the serverless MLflow App via `aws sagemaker delete-mlflow-app` and waits 60 seconds for deletion to complete, (3) destroys the MLflow resources stack, (4) destroys the SageMaker domain stack, and (5) destroys the networking stack. The networking stack includes a Lambda-backed custom resource that automatically cleans up SageMaker-created EFS file systems, orphaned ENIs, and security groups before VPC deletion. | DevOps engineer |
| Verify cleanup | Confirm in the AWS Management Console that all resources (VPC, EC2 instances, ALB, SageMaker domain, S3 buckets) have been deleted. Note that the MLflow artifacts S3 bucket has a RETAIN removal policy and must be manually deleted if no longer needed. | DevOps engineer |

## Troubleshooting

| Issue | Solution |
|-------|----------|
| CDK deployment fails with bootstrap error | Ensure CDK is bootstrapped in the target account and Region: `cdk bootstrap aws://<account-id>/<region>`. |
| `deploy.sh` fails at MLflow App creation | Ensure AWS CLI v2.34.5 or later is installed (`aws --version`). The `create-mlflow-app`, `list-mlflow-apps`, and `describe-mlflow-app` commands require this version. |
| EC2 user data script fails | Connect to the EC2 instance via Session Manager and check `/var/log/user-data.log` for errors. Common issues include AMI incompatibility or S3 download failures. |
| ALB returns 502 Bad Gateway | The Flask application may not be running. On the EC2 instance, check the service status: `systemctl status mlflowproxy`. If it's not running, check the setup: verify Python 3.13 is installed, the virtual environment exists at `/root/mlflow/app/.venv`, and the service file at `/etc/systemd/system/mlflowproxy.service` has correct environment variable values (not placeholder values). |
| MLflow UI shows blank page | The proxy may not be stripping gzip encoding headers. Verify that `Content-Encoding`, `Transfer-Encoding`, and `Content-Length` headers are removed from upstream responses in both the GET and POST blocks of `main.py`. The `requests` library automatically decompresses gzip content, so these headers must be stripped to avoid the browser trying to decompress already-decompressed content. |
| MLflow UI does not load in the iframe | Check the browser developer console for errors. Common causes: (1) The proxy is not stripping `X-Frame-Options` headers — verify the `apply_iframe_headers` function in `main.py`. (2) The iframe `src` should be `/mlflow-ui/` (with trailing slash). |
| React app shows 404 for static assets | Verify that `"homepage": "/app"` is set in `frontend/package.json` and the React build was completed successfully before running `deploy.sh`. |
| MLflow REST API calls return 403 | Verify the SigV4 signing service name is `sagemaker` (not `sagemaker-mlflow`) in `aws_utils.py`. Also check that the `x-sm-mlflow-app-arn` header is set correctly in `main.py` and that the `FlaskMlflowRole` has `sagemaker-mlflow:*` and `sagemaker:CallMlflowAppApi` permissions scoped to the MLflow App ARN. |
| MLflow REST API calls return 404 | Ensure the catch-all proxy route `/<path:path>` exists in `main.py`. This route handles all API calls like `/api/2.0/mlflow/experiments/search`. |
| AWS credentials error (403 on STS) | Verify the `FlaskMlflowRole` IAM role has the correct trust policy allowing the EC2 instance role to assume it. Check that the `SM_MLFLOW_ROLE_ARN` environment variable in the systemd service file points to the correct role ARN. |
| Stack deletion fails for networking stack | The Lambda cleanup function handles EFS, ENI, and security group cleanup automatically. If it fails, check the CloudWatch log group `/aws/lambda/vpc-cleanup-sagemaker-infra-networking` for errors. You may need to manually delete SageMaker-created EFS file systems, network interfaces, and security groups in the VPC before retrying. |

## Related resources

- [Amazon SageMaker MLflow](https://docs.aws.amazon.com/sagemaker/latest/dg/mlflow.html)
- [MLflow REST API Reference](https://mlflow.org/docs/latest/rest-api.html)
- [AWS CDK Developer Guide](https://docs.aws.amazon.com/cdk/v2/guide/home.html)
- [AWS Signature Version 4 Signing Process](https://docs.aws.amazon.com/general/latest/gr/signature-version-4.html)
- [Application Load Balancer Authentication](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-authenticate-users.html)
