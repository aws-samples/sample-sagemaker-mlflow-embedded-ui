#!/bin/bash
# =============================================================================
# Automated deployment script for SageMaker MLflow Portal
# Deploys all CDK stacks and creates serverless MLflow App in one go
# =============================================================================
set -e

STACK_PREFIX="sagemaker-infra"
REGION="${CDK_DEFAULT_REGION:-us-east-1}"

echo "============================================"
echo "  SageMaker MLflow Portal - Full Deployment"
echo "============================================"
echo ""

# Step 1: Deploy Networking + SageMaker Domain + MLflow Resources stacks
echo "[Step 1/4] Deploying infrastructure stacks (Networking, SageMaker Domain, MLflow Resources)..."
cdk deploy ${STACK_PREFIX}-networking ${STACK_PREFIX}-domain ${STACK_PREFIX}-mlflow \
  --require-approval never \
  --outputs-file cdk-outputs.json

echo "[Step 1/4] Infrastructure stacks deployed successfully."
echo ""

# Step 2: Extract MLflow role ARN and S3 bucket from CDK outputs
echo "[Step 2/4] Extracting MLflow role ARN and S3 bucket from stack outputs..."

MLFLOW_ROLE_ARN=$(cat cdk-outputs.json | python3 -c "
import json, sys
data = json.load(sys.stdin)
stack = data.get('${STACK_PREFIX}-mlflow', {})
for key, value in stack.items():
    if 'MlflowRoleArn' in key:
        print(value)
        break
")

MLFLOW_BUCKET=$(cat cdk-outputs.json | python3 -c "
import json, sys
data = json.load(sys.stdin)
stack = data.get('${STACK_PREFIX}-mlflow', {})
for key, value in stack.items():
    if 'ArtifactsBucket' in key or 'BucketName' in key:
        print(value)
        break
")

DOMAIN_ID=$(cat cdk-outputs.json | python3 -c "
import json, sys
data = json.load(sys.stdin)
stack = data.get('${STACK_PREFIX}-domain', {})
for key, value in stack.items():
    if 'DomainId' in key:
        print(value)
        break
")

if [ -z "$MLFLOW_ROLE_ARN" ] || [ -z "$MLFLOW_BUCKET" ] || [ -z "$DOMAIN_ID" ]; then
  echo "ERROR: Could not extract MLflow role ARN, bucket name, or domain ID from CDK outputs."
  echo "Check cdk-outputs.json for the correct output keys."
  exit 1
fi

MLFLOW_APP_NAME="mlflow-app-${DOMAIN_ID}"

echo "  Domain ID:       $DOMAIN_ID"
echo "  MLflow App Name: $MLFLOW_APP_NAME"
echo "  MLflow Role ARN: $MLFLOW_ROLE_ARN"
echo "  MLflow Bucket:   $MLFLOW_BUCKET"
echo ""

# Step 3: Create serverless MLflow App via AWS CLI
echo "[Step 3/4] Creating serverless MLflow App via AWS CLI..."

# Check if MLflow App already exists using list-mlflow-apps
EXISTING_ARN=$(aws sagemaker list-mlflow-apps \
  --region "$REGION" \
  --no-paginate 2>/dev/null | python3 -c "
import json, sys
data = json.load(sys.stdin)
for app in data.get('Summaries', []):
    if app.get('Name') == '$MLFLOW_APP_NAME':
        print(app.get('Arn', ''))
        break
" 2>/dev/null || true)

if [ -n "$EXISTING_ARN" ]; then
  echo "  MLflow App '$MLFLOW_APP_NAME' already exists."
  MLFLOW_APP_ARN="$EXISTING_ARN"
else
  echo "  Creating new MLflow App '$MLFLOW_APP_NAME' (takes ~2-3 minutes)..."
  CREATE_RESULT=$(aws sagemaker create-mlflow-app \
    --name "$MLFLOW_APP_NAME" \
    --role-arn "$MLFLOW_ROLE_ARN" \
    --artifact-store-uri "s3://$MLFLOW_BUCKET" \
    --region "$REGION")

  MLFLOW_APP_ARN=$(echo "$CREATE_RESULT" | python3 -c "
import json, sys
data = json.load(sys.stdin)
print(data.get('Arn', ''))
")

  echo "  MLflow App creation initiated. It may take 2-3 minutes to become fully active."
  echo "  The ARN is available immediately — proceeding with deployment."
fi

if [ -z "$MLFLOW_APP_ARN" ]; then
  echo "ERROR: Could not get MLflow App ARN."
  exit 1
fi

echo "  MLflow App ARN: $MLFLOW_APP_ARN"
echo ""

# Step 4: Deploy Flask App stack with MLflow App ARN
echo "[Step 4/4] Deploying Flask App stack with MLflow App ARN..."
cdk deploy ${STACK_PREFIX}-flaskapp \
  --require-approval never \
  --context mlflowAppArn="$MLFLOW_APP_ARN" \
  --outputs-file cdk-outputs.json

echo ""
echo "============================================"
echo "  Deployment Complete!"
echo "============================================"
echo ""
echo "MLflow App ARN: $MLFLOW_APP_ARN"

# Extract ALB URL from outputs
ALB_URL=$(cat cdk-outputs.json | python3 -c "
import json, sys
data = json.load(sys.stdin)
stack = data.get('${STACK_PREFIX}-flaskapp', {})
for key, value in stack.items():
    if 'ALBUrl' in key or 'ALBDns' in key:
        print(value)
        break
" 2>/dev/null || echo "Check AWS Console")

echo "ALB URL: $ALB_URL"
echo ""
echo "Next steps:"
echo "  1. SSM into the EC2 instance"
echo "  2. Run: sudo bash /root/install_python13.sh"
echo "  3. Run: sudo bash /root/setup_mlflow_proxy_app.sh"
echo "  4. Access the portal at the ALB URL above"
