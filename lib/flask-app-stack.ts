import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as targets from "aws-cdk-lib/aws-elasticloadbalancingv2-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import { Construct } from "constructs";

export interface FlaskAppStackProps extends cdk.StackProps {
  vpc: ec2.IVpc;
  privateSubnets: ec2.ISubnet[];
  mlflowAppArn: string;
  mlflowRoleArn: string;
}

export class FlaskAppStack extends cdk.Stack {
  public readonly ec2Instance: ec2.Instance;
  public readonly applicationLoadBalancer: elbv2.ApplicationLoadBalancer;
  public readonly ec2SecurityGroup: ec2.SecurityGroup;
  public readonly ec2Role: iam.Role;
  public readonly flaskMlflowRole: iam.Role;
  public readonly helperScriptsBucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: FlaskAppStackProps) {
    super(scope, id, props);

    // Parameter for EC2 AMI ID
    const amiIdParameter = new cdk.CfnParameter(this, "EC2AmiId", {
      type: "String",
      default: "ami-0b6c6ebed2801a5cb",
      description: "AMI ID for EC2 instance (Ubuntu 24.04 LTS)",
      allowedPattern: "^ami-[0-9a-f]{8,17}$",
      constraintDescription: "Must be a valid AMI ID (ami-xxxxxxxxx)",
    });

    // Create EC2 security group
    this.ec2SecurityGroup = this.createEc2SecurityGroup(props.vpc);

    // Create S3 bucket for helper scripts
    this.helperScriptsBucket = this.createHelperScriptsBucket();

    // Create Flask MLflow role first (dedicated for Flask app operations)
    this.flaskMlflowRole = this.createFlaskMlflowRole(
      props.mlflowAppArn
    );

    // Create EC2 instance
    const { instance, role } = this.createEc2Instance(
      props.vpc,
      amiIdParameter,
      props
    );
    this.ec2Instance = instance;
    this.ec2Role = role;

    // Update Flask MLflow role trust to allow EC2 role to assume it
    this.updateFlaskMlflowRoleTrust();

    // Create Application Load Balancer
    this.applicationLoadBalancer = this.createApplicationLoadBalancer(
      props.vpc
    );

    // Output important values
    new cdk.CfnOutput(this, "EC2InstanceId", {
      value: this.ec2Instance.instanceId,
      description: "EC2 Instance ID",
      exportName: `${this.stackName}-EC2InstanceId`,
    });

    new cdk.CfnOutput(this, "ALBDnsName", {
      value: this.applicationLoadBalancer.loadBalancerDnsName,
      description: "Application Load Balancer DNS Name",
      exportName: `${this.stackName}-ALBDnsName`,
    });

    new cdk.CfnOutput(this, "ALBUrl", {
      value: `http://${this.applicationLoadBalancer.loadBalancerDnsName}`,
      description: "Application Load Balancer URL (standard HTTP port 80)",
    });

    new cdk.CfnOutput(this, "HelperScriptsBucketName", {
      value: this.helperScriptsBucket.bucketName,
      description: "S3 bucket containing helper scripts",
      exportName: `${this.stackName}-HelperScriptsBucket`,
    });
  }

  private createEc2SecurityGroup(vpc: ec2.IVpc): ec2.SecurityGroup {
    const securityGroup = new ec2.SecurityGroup(this, "EC2SecurityGroup", {
      vpc: vpc,
      description: "Security group for EC2 instance",
      allowAllOutbound: true,
    });

    // Note: ALB access will be added later after ALB is created
    return securityGroup;
  }

  private createEc2Instance(
    vpc: ec2.IVpc,
    amiIdParameter: cdk.CfnParameter,
    props: FlaskAppStackProps
  ): { instance: ec2.Instance; role: iam.Role } {
    // Create IAM role for EC2 instance
    const ec2Role = new iam.Role(this, "EC2InstanceRole", {
      assumedBy: new iam.ServicePrincipal("ec2.amazonaws.com"),
      description: "IAM role for EC2 instance",
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          "AmazonSSMManagedInstanceCore"
        ),
      ],
    });

    // Grant EC2 role access to S3 for downloading helpers files
    this.helperScriptsBucket.grantRead(ec2Role);

    // Grant EC2 role permission to assume the Flask MLflow role
    ec2Role.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sts:AssumeRole"],
        resources: [this.flaskMlflowRole.roleArn],
      })
    );

    // Use specified Ubuntu 24.04 LTS AMI
    const ubuntuImage = ec2.MachineImage.genericLinux({
      [this.region]: amiIdParameter.valueAsString,
    });

    // User data script to download from S3 and setup systemd service
    const userData = ec2.UserData.forLinux();

    // Store props values for use in user data
    const mlflowRoleArn = this.flaskMlflowRole.roleArn;
    const mlflowAppArn = props.mlflowAppArn;
    const awsRegion = this.region;

    userData.addCommands(
      "#!/bin/bash",
      "set -e", // Exit on any error
      "exec > >(tee /var/log/user-data.log) 2>&1", // Log all output
      "echo 'Instance started successfully'",

      // Configure dpkg to avoid interactive prompts
      "export DEBIAN_FRONTEND=noninteractive",
      "dpkg --configure -a",

      // Wait for Ubuntu's unattended-upgrades / auto apt to finish
      "echo 'Waiting for apt lock to be released...'",
      "for i in {1..30}; do fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1 || break; echo \"  apt lock held, waiting 10s (attempt $i/30)...\"; sleep 10; done",

      // Update package list and install required packages with retries
      "echo 'Updating package list...'",
      "for i in {1..5}; do apt-get update -y && break || sleep 30; done",

      "echo 'Installing required packages...'",
      "for i in {1..5}; do apt-get install -y curl unzip wget ca-certificates gnupg lsb-release && break || echo \"  apt install failed, retrying in 30s (attempt $i/5)...\"; sleep 30; done",

      // Install AWS CLI v2 with proper error handling
      "echo 'Installing AWS CLI v2...'",
      "cd /tmp",
      "curl 'https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip' -o 'awscliv2.zip'",
      "unzip -q awscliv2.zip",
      "./aws/install",
      "echo 'AWS CLI v2 installed'",

      // Verify AWS CLI installation
      "/usr/local/bin/aws --version",

      // Download the helpers folder from S3 bucket
      "echo 'Downloading helpers folder from S3...'",
      "cd /tmp",
      "mkdir -p helpers",
      `/usr/local/bin/aws s3 cp s3://${this.helperScriptsBucket.bucketName}/helpers helpers --recursive`,
      "echo 'Downloaded helpers folder from S3'",

      // Verify download
      "echo 'Contents of /tmp after download:'",
      "ls -la /tmp/",
      "echo 'Contents of /tmp/helpers:'",
      "ls -la /tmp/helpers/ || echo 'helpers directory not found'",

      // Create /root/mlflow directory and copy files with error checking
      "echo 'Setting up MLflow application files...'",
      "mkdir -p /root/mlflow",

      // Check if helpers were downloaded successfully
      "if [ -d '/tmp/helpers' ]; then",
      "  echo 'Helpers directory found, copying files...'",
      "  cp -r /tmp/helpers/app /root/mlflow/ || echo 'Failed to copy app directory'",
      "  echo 'Copied app to /root/mlflow/app'",

      // Copy frontend directory
      "  cp -r /tmp/helpers/frontend /root/mlflow/frontend || echo 'Failed to copy frontend directory'",
      "  echo 'Copied frontend to /root/mlflow/frontend'",

      "  # Copy helper scripts to /root directory",
      "  cp /tmp/helpers/install_python13.sh /root/ || echo 'install_python13.sh not found'",
      "  cp /tmp/helpers/setup_mlflow_proxy_app.sh /root/ || echo 'setup_mlflow_proxy_app.sh not found'",
      "  chmod +x /root/install_python13.sh || true",
      "  chmod +x /root/setup_mlflow_proxy_app.sh || true",
      "  echo 'Copied helper scripts to /root/'",

      "  # Copy and update the systemd service file",
      "  cp /tmp/helpers/mlflowproxy.service /etc/systemd/system/mlflowproxy.service || echo 'mlflowproxy.service not found'",
      "else",
      "  echo 'ERROR: Helpers directory not found! S3 download may have failed.'",
      "  exit 1",
      "fi",

      // Replace placeholder values in the service file
      `sed -i 's|<SM_MLFLOW_ROLE_ARN_VALUE>|${mlflowRoleArn}|g' /etc/systemd/system/mlflowproxy.service`, // nosemgrep
      `sed -i 's|<SM_MLFLOW_AWS_REGION_VALUE>|${awsRegion}|g' /etc/systemd/system/mlflowproxy.service`, // nosemgrep
      `sed -i 's|<SM_MLFLOW_TRACKING_ARN_VALUE>|${mlflowAppArn}|g' /etc/systemd/system/mlflowproxy.service`, // nosemgrep

      // Verify the service file was updated
      "echo 'Service file contents:'",
      "cat /etc/systemd/system/mlflowproxy.service",

      // Clean up temporary files
      "echo 'Cleaning up temporary files...'",
      "rm -rf /tmp/helpers",
      "rm -f /tmp/awscliv2.zip",
      "rm -rf /tmp/aws",
      "echo 'Cleaned up temporary files'",

      // Final status
      "echo 'MLflow proxy app configured with actual stack values'",
      "echo 'User data script completed successfully'",
      "echo 'Ready for application deployment'",

    );

    const instance = new ec2.Instance(this, "proxy-server", {
      vpc: vpc,
      instanceType: ec2.InstanceType.of(
        ec2.InstanceClass.T3,
        ec2.InstanceSize.XLARGE
      ),
      machineImage: ubuntuImage,
      securityGroup: this.ec2SecurityGroup,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      role: ec2Role,
      userData: userData,
    });

    return { instance, role: ec2Role };
  }

  private createApplicationLoadBalancer(
    vpc: ec2.IVpc
  ): elbv2.ApplicationLoadBalancer {
    // Create ALB in public subnets
    const alb = new elbv2.ApplicationLoadBalancer(
      this,
      "ApplicationLoadBalancer",
      {
        vpc: vpc,
        internetFacing: true,
        vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      }
    );

    // Add inbound rules to ALB security group to allow HTTP traffic from internet
    alb.connections.allowFromAnyIpv4(
      ec2.Port.tcp(80),
      "Allow HTTP traffic from internet on port 80"
    );

    // Create target group for EC2 instance
    const targetGroup = new elbv2.ApplicationTargetGroup(
      this,
      "EC2TargetGroup",
      {
        vpc: vpc,
        port: 5000,
        protocol: elbv2.ApplicationProtocol.HTTP,
        targets: [new targets.InstanceTarget(this.ec2Instance, 5000)],
        healthCheck: {
          enabled: true,
          path: "/health",
          port: "5000",
          protocol: elbv2.Protocol.HTTP,
          healthyThresholdCount: 2,
          unhealthyThresholdCount: 2,
          timeout: cdk.Duration.seconds(5),
          interval: cdk.Duration.seconds(30),
        },
        targetGroupName: "EC2-TargetGroup",
      }
    );

    // Create listener on port 80 (standard HTTP) pointing to target group on port 5000
    alb.addListener("ALBListener", {
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      defaultTargetGroups: [targetGroup],
    });

    // Allow ALB to access EC2 instance on port 5000
    this.ec2SecurityGroup.addIngressRule(
      ec2.Peer.securityGroupId(
        alb.connections.securityGroups[0].securityGroupId
      ),
      ec2.Port.tcp(5000),
      "Allow ALB to access EC2 instance on port 5000"
    );

    // Add explicit outbound rule for ALB to connect to port 5000 anywhere
    alb.connections.allowToAnyIpv4(
      ec2.Port.tcp(5000),
      "Allow ALB outbound to any destination on port 5000"
    );

    return alb;
  }

  private createHelperScriptsBucket(): s3.Bucket {
    // Create S3 bucket for helper scripts
    const bucket = new s3.Bucket(this, "HelperScriptsBucket", {
      bucketName: `sm-mlflow-helper-scripts-${this.account}-${this.region}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      versioned: false,
      publicReadAccess: false,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    });

    // Deploy helper scripts to S3 bucket
    // Exclude node_modules (build folder is kept — React is pre-built locally)
    new s3deploy.BucketDeployment(this, "DeployHelperScripts", {
      sources: [
        s3deploy.Source.asset("./helpers", {
          exclude: [
            "frontend/node_modules",
            "frontend/node_modules/**",
            ".git",
            ".git/**",
          ],
        }),
      ],
      destinationBucket: bucket,
      destinationKeyPrefix: "helpers/",
      memoryLimit: 1024,
    });

    return bucket;
  }

  private createFlaskMlflowRole(mlflowAppArn: string): iam.Role {
    const role = new iam.Role(this, "FlaskMlflowRole", {
      assumedBy: new iam.AccountRootPrincipal(), // Temporary - will be replaced in updateFlaskMlflowRoleTrust()
      description:
        "Dedicated role for Flask app to access MLflow with specific permissions",
    });

    // Add MLflow UI access permission (global)
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "VisualEditor0",
        effect: iam.Effect.ALLOW,
        actions: ["sagemaker-mlflow:AccessUI"],
        resources: ["*"],
      })
    );

    // Add MLflow App permissions (scoped to specific app)
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "VisualEditor1",
        effect: iam.Effect.ALLOW,
        actions: ["sagemaker-mlflow:*", "sagemaker:CallMlflowAppApi"],
        resources: [mlflowAppArn],
      })
    );

    return role;
  }

  private updateFlaskMlflowRoleTrust(): void {
    // Set the Flask MLflow role to be assumed only by the specific EC2 role
    const trustPolicy = new iam.PolicyDocument({
      statements: [
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          principals: [new iam.ArnPrincipal(this.ec2Role.roleArn)],
          actions: ["sts:AssumeRole"],
        }),
      ],
    });

    // Replace the entire assume role policy to ensure only one trust relationship
    (
      this.flaskMlflowRole.node.defaultChild as iam.CfnRole
    ).assumeRolePolicyDocument = trustPolicy;
  }
}
