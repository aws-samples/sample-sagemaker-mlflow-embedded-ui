import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as s3 from "aws-cdk-lib/aws-s3";

import { Construct } from "constructs";

export interface ManagedMlflowStackProps extends cdk.StackProps {
  vpc: ec2.Vpc;
  privateSubnets: ec2.ISubnet[];
}

export class ManagedMlflowStack extends cdk.Stack {
  public readonly mlflowArtifactsBucket: s3.Bucket;
  public readonly mlflowRole: iam.Role;

  constructor(scope: Construct, id: string, props: ManagedMlflowStackProps) {
    super(scope, id, props);

    // Create S3 bucket for MLflow artifacts
    this.mlflowArtifactsBucket = this.createMlflowArtifactsBucket();

    // Create MLflow role (used by the MLflow App created via AWS CLI)
    this.mlflowRole = this.createMlflowRole();

    // Outputs — used by deploy.sh to create the MLflow App via AWS CLI
    new cdk.CfnOutput(this, "MlflowRoleArn", {
      value: this.mlflowRole.roleArn,
      description: "IAM Role ARN for MLflow App",
      exportName: `${this.stackName}-MlflowRoleArn`,
    });

    new cdk.CfnOutput(this, "MlflowArtifactsBucketName", {
      value: this.mlflowArtifactsBucket.bucketName,
      description: "S3 bucket for MLflow artifacts",
      exportName: `${this.stackName}-ArtifactsBucket`,
    });
  }

  private createMlflowArtifactsBucket(): s3.Bucket {
    return new s3.Bucket(this, "MlflowArtifactsBucket", {
      versioned: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      lifecycleRules: [
        {
          id: "DeleteIncompleteMultipartUploads",
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(7),
        },
        {
          id: "TransitionToIA",
          transitions: [
            {
              storageClass: s3.StorageClass.INFREQUENT_ACCESS,
              transitionAfter: cdk.Duration.days(90),
            },
            {
              storageClass: s3.StorageClass.GLACIER,
              transitionAfter: cdk.Duration.days(365),
            },
          ],
        },
      ],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
  }

  private createMlflowRole(): iam.Role {
    const role = new iam.Role(this, "MlflowRole", {
      assumedBy: new iam.ServicePrincipal("sagemaker.amazonaws.com"),
      description: "Role for serverless MLflow App with artifact and model registry permissions",
    });

    // Add permissions for S3 artifacts bucket
    role.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:Get*", "s3:Put*", "s3:List*"],
        resources: [
          this.mlflowArtifactsBucket.bucketArn,
          `${this.mlflowArtifactsBucket.bucketArn}/*`,
        ],
      })
    );

    // Add SageMaker model package permissions for tagging and management
    role.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "sagemaker:AddTags",
          "sagemaker:CreateModelPackageGroup",
          "sagemaker:DescribeModelPackageGroup",
        ],
        resources: [
          `arn:aws:sagemaker:${this.region}:${this.account}:model-package-group/*`,
        ],
      })
    );

    // Add model registry list permissions (requires broader scope)
    role.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "sagemaker:CreateModelPackage",
          "sagemaker:UpdateModelPackage",
          "sagemaker:ListTags",
        ],
        resources: [
          `arn:aws:sagemaker:${this.region}:${this.account}:model-package/*`,
        ],
      })
    );

    return role;
  }
}
