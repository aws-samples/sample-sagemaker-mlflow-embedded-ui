import * as cdk from "aws-cdk-lib";
import * as sagemaker from "aws-cdk-lib/aws-sagemaker";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ec2 from "aws-cdk-lib/aws-ec2";

import { Construct } from "constructs";

export interface SageMakerDomainStackProps extends cdk.StackProps {
  vpc: ec2.Vpc;
  privateSubnets: ec2.ISubnet[];
  securityGroup: ec2.SecurityGroup;
}

export class SageMakerDomainStack extends cdk.Stack {
  public readonly domain: sagemaker.CfnDomain;
  public readonly executionRole: iam.Role;

  constructor(scope: Construct, id: string, props: SageMakerDomainStackProps) {
    super(scope, id, props);

    // Create execution role for SageMaker
    this.executionRole = this.createSageMakerExecutionRole();

    // Create SageMaker Domain
    this.domain = this.createSageMakerDomain(props);

    // Create default user profile
    this.createDefaultUserProfile();



    // Outputs
    new cdk.CfnOutput(this, "DomainId", {
      value: this.domain.attrDomainId,
      description: "SageMaker Domain ID",
      exportName: `${this.stackName}-DomainId`,
    });

    new cdk.CfnOutput(this, "DomainUrl", {
      value: `https://${this.domain.attrDomainId}.studio.${this.region}.sagemaker.aws`,
      description: "SageMaker Studio URL",
    });

    new cdk.CfnOutput(this, "ExecutionRoleArn", {
      value: this.executionRole.roleArn,
      description: "SageMaker Execution Role ARN",
      exportName: `${this.stackName}-ExecutionRoleArn`,
    });
  }

  private createSageMakerExecutionRole(): iam.Role {
    const role = new iam.Role(this, "SageMakerExecutionRole", {
      assumedBy: new iam.ServicePrincipal("sagemaker.amazonaws.com"),
      description: "Execution role for SageMaker Domain and MLflow",
    });

    // Add MLflow App permissions
    role.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "sagemaker-mlflow:*",
          "sagemaker:CallMlflowAppApi",
          "sagemaker:DescribeMlflowApp",
          "sagemaker:ListTags",
        ],
        resources: [
          `arn:aws:sagemaker:${this.region}:${this.account}:mlflow-app/*`,
        ],
      })
    );

    // Add MLflow App list permissions (requires broader scope)
    role.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sagemaker:ListMlflowApps"],
        resources: ["*"],
      })
    );

    // Add SageMaker domain permissions (required for SageMaker Studio access)
    role.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "sagemaker:DescribeDomain",
          "sagemaker:ListDomains",
          "sagemaker:DescribeUserProfile",
          "sagemaker:ListUserProfiles",
          "sagemaker:DescribeApp",
          "sagemaker:ListApps",
        ],
        resources: [
          `arn:aws:sagemaker:${this.region}:${this.account}:domain/*`,
          `arn:aws:sagemaker:${this.region}:${this.account}:user-profile/*/*`,
          `arn:aws:sagemaker:${this.region}:${this.account}:app/*/*`,
        ],
      })
    );

    return role;
  }

  // Method to allow EC2 roles to assume the MLflow role
  public allowRoleToAssumeExecutionRole(role: iam.IRole): void {
    this.executionRole.assumeRolePolicy?.addStatements(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        principals: [role],
        actions: ["sts:AssumeRole"],
      })
    );
  }

  private createSageMakerDomain(
    props: SageMakerDomainStackProps
  ): sagemaker.CfnDomain {
    const domain = new sagemaker.CfnDomain(this, "SageMakerDomain", {
      authMode: "IAM",
      defaultUserSettings: {
        executionRole: this.executionRole.roleArn,
        securityGroups: [props.securityGroup.securityGroupId],
        jupyterServerAppSettings: {
          defaultResourceSpec: {
            instanceType: "system",
          },
        },
      },
      domainName: "sagemaker-mlflow-domain",
      subnetIds: props.privateSubnets.map((subnet) => subnet.subnetId),
      vpcId: props.vpc.vpcId,
      appNetworkAccessType: "VpcOnly",
      domainSettings: {
        securityGroupIds: [props.securityGroup.securityGroupId],
      },
    });

    // Set removal policy to delete the domain when stack is destroyed
    domain.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    return domain;
  }

  private createDefaultUserProfile(): sagemaker.CfnUserProfile {
    const userProfile = new sagemaker.CfnUserProfile(
      this,
      "DefaultUserProfile",
      {
        domainId: this.domain.attrDomainId,
        userProfileName: "default-user",
        userSettings: {
          executionRole: this.executionRole.roleArn,
          jupyterServerAppSettings: {
            defaultResourceSpec: {
              instanceType: "system",
            },
          },
        },
      }
    );

    // Set removal policy to delete the user profile when stack is destroyed
    userProfile.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    return userProfile;
  }

}
