#!/usr/bin/env node
import "source-map-support/register";
import * as cdk from "aws-cdk-lib";
import { Aspects } from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";
import { NetworkingStack } from "../lib/networking-stack";
import { SageMakerDomainStack } from "../lib/sagemaker-domain-stack";
import { ManagedMlflowStack } from "../lib/managed-mlflow-stack";
import { FlaskAppStack } from "../lib/flask-app-stack";

const app = new cdk.App();

// Environment configuration
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION || "us-east-1",
};

// Stack naming convention
const stackPrefix = "sagemaker-infra";

// 1. Networking Stack - Foundation layer
const networkingStack = new NetworkingStack(app, `${stackPrefix}-networking`, {
  env,
  description: "VPC and networking infrastructure for SageMaker and MLflow",
});

// 2. SageMaker Domain Stack - Depends on networking
const sageMakerStack = new SageMakerDomainStack(app, `${stackPrefix}-domain`, {
  env,
  description: "SageMaker Domain with required configurations",
  vpc: networkingStack.vpc,
  privateSubnets: networkingStack.privateSubnets,
  securityGroup: networkingStack.sageMakerSecurityGroup,
});

// 3. MLflow Resources Stack - Creates IAM role and S3 bucket for MLflow App
const mlflowStack = new ManagedMlflowStack(app, `${stackPrefix}-mlflow`, {
  env,
  description: "IAM role and S3 bucket for serverless MLflow App",
  vpc: networkingStack.vpc,
  privateSubnets: networkingStack.privateSubnets,
});

// 4. Flask App Stack - Depends on networking and MLflow
// MLflow App ARN is passed via context (set by deploy.sh after creating the app via AWS CLI)
const mlflowAppArn = app.node.tryGetContext("mlflowAppArn") || "PLACEHOLDER-DEPLOY-SCRIPT-WILL-SET-THIS";
const flaskAppStack = new FlaskAppStack(app, `${stackPrefix}-flaskapp`, {
  env,
  description: "Flask application with EC2 instance and ALB",
  vpc: networkingStack.vpc,
  privateSubnets: networkingStack.privateSubnets,
  mlflowAppArn: mlflowAppArn,
  mlflowRoleArn: mlflowStack.mlflowRole.roleArn,
});

// Add dependencies
sageMakerStack.addDependency(networkingStack);
mlflowStack.addDependency(networkingStack);
flaskAppStack.addDependency(networkingStack);
flaskAppStack.addDependency(mlflowStack);

// Add tags to all stacks
const commonTags = {
  Project: "sagemaker-infra",
  Environment: "Development",
  ManagedBy: "CDK",
};

Object.entries(commonTags).forEach(([key, value]) => {
  cdk.Tags.of(networkingStack).add(key, value);
  cdk.Tags.of(sageMakerStack).add(key, value);
  cdk.Tags.of(mlflowStack).add(key, value);
  cdk.Tags.of(flaskAppStack).add(key, value);
});
// Add CDK Nag for security and best practices checking (optional)
if (process.env.ENABLE_CDK_NAG === "true") {
  Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));
}
