import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as cr from "aws-cdk-lib/custom-resources";
import { Construct } from "constructs";

export class NetworkingStack extends cdk.Stack {
  public readonly vpc: ec2.Vpc;
  public readonly privateSubnets: ec2.ISubnet[];
  public readonly sageMakerSecurityGroup: ec2.SecurityGroup;
  public readonly vpcEndpoints: { [key: string]: ec2.InterfaceVpcEndpoint };

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Create VPC with public and private subnets across multiple AZs
    this.vpc = new ec2.Vpc(this, "SageMakerVpc", {
      ipAddresses: ec2.IpAddresses.cidr("10.0.0.0/16"),
      maxAzs: 3,
      enableDnsHostnames: true,
      enableDnsSupport: true,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: "Public",
          subnetType: ec2.SubnetType.PUBLIC,
        },
        {
          cidrMask: 24,
          name: "Private",
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
        },
        {
          cidrMask: 28,
          name: "Isolated",
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
        },
      ],
    });

    this.privateSubnets = this.vpc.privateSubnets;

    // Security Group for SageMaker Domain
    this.sageMakerSecurityGroup = new ec2.SecurityGroup(
      this,
      "SageMakerSecurityGroup",
      {
        vpc: this.vpc,
        description: "Security group for SageMaker Domain and MLflow",
        allowAllOutbound: true,
      }
    );

    // Allow HTTPS traffic within the security group
    this.sageMakerSecurityGroup.addIngressRule(
      this.sageMakerSecurityGroup,
      ec2.Port.tcp(443),
      "Allow HTTPS within security group"
    );

    // Allow NFS traffic for EFS (if needed for shared storage)
    this.sageMakerSecurityGroup.addIngressRule(
      this.sageMakerSecurityGroup,
      ec2.Port.tcp(2049),
      "Allow NFS for EFS"
    );

    // Create VPC Endpoints for AWS services to reduce NAT Gateway costs
    this.vpcEndpoints = this.createVpcEndpoints();

    // Create cleanup custom resource (executes before networking components are deleted)
    this.createCleanupResource();

    // Output important values
    new cdk.CfnOutput(this, "VpcId", {
      value: this.vpc.vpcId,
      description: "VPC ID for SageMaker and MLflow infrastructure",
      exportName: `${this.stackName}-VpcId`,
    });

    new cdk.CfnOutput(this, "PrivateSubnetIds", {
      value: this.privateSubnets.map((subnet) => subnet.subnetId).join(","),
      description: "Private subnet IDs",
      exportName: `${this.stackName}-PrivateSubnetIds`,
    });

    new cdk.CfnOutput(this, "SecurityGroupId", {
      value: this.sageMakerSecurityGroup.securityGroupId,
      description: "Security Group ID for SageMaker",
      exportName: `${this.stackName}-SecurityGroupId`,
    });
  }

  private createVpcEndpoints(): { [key: string]: ec2.InterfaceVpcEndpoint } {
    const endpoints: { [key: string]: ec2.InterfaceVpcEndpoint } = {};

    // S3 Gateway endpoint
    new ec2.GatewayVpcEndpoint(this, "S3Endpoint", {
      vpc: this.vpc,
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
    });

    // SageMaker API endpoint
    endpoints["sagemaker-api"] = new ec2.InterfaceVpcEndpoint(
      this,
      "SageMakerApiEndpoint",
      {
        vpc: this.vpc,
        service: ec2.InterfaceVpcEndpointAwsService.SAGEMAKER_API,
        subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        securityGroups: [this.sageMakerSecurityGroup],
        privateDnsEnabled: true,
      }
    );

    // SageMaker Runtime endpoint
    endpoints["sagemaker-runtime"] = new ec2.InterfaceVpcEndpoint(
      this,
      "SageMakerRuntimeEndpoint",
      {
        vpc: this.vpc,
        service: ec2.InterfaceVpcEndpointAwsService.SAGEMAKER_RUNTIME,
        subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        securityGroups: [this.sageMakerSecurityGroup],
        privateDnsEnabled: true,
      }
    );

    // ECR API endpoint
    endpoints["ecr-api"] = new ec2.InterfaceVpcEndpoint(
      this,
      "EcrApiEndpoint",
      {
        vpc: this.vpc,
        service: ec2.InterfaceVpcEndpointAwsService.ECR,
        subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        securityGroups: [this.sageMakerSecurityGroup],
        privateDnsEnabled: true,
      }
    );

    // ECR Docker endpoint
    endpoints["ecr-dkr"] = new ec2.InterfaceVpcEndpoint(
      this,
      "EcrDkrEndpoint",
      {
        vpc: this.vpc,
        service: ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER,
        subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        securityGroups: [this.sageMakerSecurityGroup],
        privateDnsEnabled: true,
      }
    );

    // CloudWatch Logs endpoint
    endpoints["logs"] = new ec2.InterfaceVpcEndpoint(this, "LogsEndpoint", {
      vpc: this.vpc,
      service: ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS,
      subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [this.sageMakerSecurityGroup],
      privateDnsEnabled: true,
    });

    // CloudWatch Monitoring endpoint
    endpoints["monitoring"] = new ec2.InterfaceVpcEndpoint(
      this,
      "MonitoringEndpoint",
      {
        vpc: this.vpc,
        service: ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_MONITORING,
        subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        securityGroups: [this.sageMakerSecurityGroup],
        privateDnsEnabled: true,
      }
    );

    // STS endpoint
    endpoints["sts"] = new ec2.InterfaceVpcEndpoint(this, "StsEndpoint", {
      vpc: this.vpc,
      service: ec2.InterfaceVpcEndpointAwsService.STS,
      subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [this.sageMakerSecurityGroup],
      privateDnsEnabled: true,
    });

    // KMS endpoint
    endpoints["kms"] = new ec2.InterfaceVpcEndpoint(this, "KmsEndpoint", {
      vpc: this.vpc,
      service: ec2.InterfaceVpcEndpointAwsService.KMS,
      subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [this.sageMakerSecurityGroup],
      privateDnsEnabled: true,
    });

    return endpoints;
  }

  private createCleanupResource(): void {
    // Create IAM role for the cleanup Lambda function
    const cleanupRole = new iam.Role(this, "VpcCleanupRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      description:
        "Role for VPC EFS and security group cleanup Lambda function",
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          "service-role/AWSLambdaBasicExecutionRole"
        ),
      ],
    });

    // Add permissions to describe and delete EFS file systems and security groups
    cleanupRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          // EFS permissions (using correct elasticfilesystem prefix)
          "elasticfilesystem:DescribeFileSystems",
          "elasticfilesystem:DescribeMountTargets",
          "elasticfilesystem:DeleteMountTarget",
          "elasticfilesystem:DeleteFileSystem",
          "elasticfilesystem:DescribeTags",
          "elasticfilesystem:ListTagsForResource",
          // EC2 permissions for ENIs and security groups
          "ec2:DescribeVpcs",
          "ec2:DescribeSubnets",
          "ec2:DescribeNetworkInterfaces",
          "ec2:DeleteNetworkInterface",
          "ec2:DetachNetworkInterface",
          "ec2:DescribeSecurityGroups",
          "ec2:DeleteSecurityGroup",
          "ec2:RevokeSecurityGroupIngress",
          "ec2:RevokeSecurityGroupEgress",
          // VPC endpoint permissions
          "ec2:DescribeVpcEndpoints",
          "ec2:DeleteVpcEndpoints",
          // SageMaker permissions to discover domain ID
          "sagemaker:DescribeDomain",
          "sagemaker:ListDomains",
        ],
        resources: ["*"],
      })
    );

    // Create CloudWatch log group for the Lambda function
    const logGroup = new logs.LogGroup(this, "VpcCleanupLogGroup", {
      logGroupName: `/aws/lambda/vpc-cleanup-${this.stackName}`,
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Create Lambda function for EFS and security group cleanup
    const cleanupFunction = new lambda.Function(this, "VpcCleanupFunction", {
      runtime: lambda.Runtime.PYTHON_3_11,
      handler: "index.handler",
      role: cleanupRole,
      timeout: cdk.Duration.minutes(10),
      logGroup: logGroup,
      code: lambda.Code.fromInline(`
import boto3
import json
import time
import logging
import urllib3

logger = logging.getLogger()
logger.setLevel(logging.INFO)

def handler(event, context):
    logger.info(f"Received event: {json.dumps(event)}")
    
    try:
        request_type = event['RequestType']
        domain_name = event['ResourceProperties']['DomainName']
        vpc_id = event['ResourceProperties']['VpcId']
        stack_name = event['ResourceProperties']['StackName']
        response_url = event.get('ResponseURL')
        
        logger.info(f"Request type: {request_type}, Domain Name: {domain_name}, VPC ID: {vpc_id}, Stack: {stack_name}")
        
        physical_resource_id = f'vpc-cleanup-{stack_name}'
        
        if request_type == 'Create':
            logger.info("VPC cleanup resource created - will clean up EFS and security groups on stack deletion")
        elif request_type == 'Update':
            logger.info("VPC cleanup resource updated - no action needed")
        elif request_type == 'Delete':
            logger.info("Stack being deleted - starting EFS and security group cleanup process...")
            cleanup_efs_and_security_groups(domain_name, vpc_id, stack_name)
            logger.info("EFS and security group cleanup completed successfully")
        else:
            logger.info(f"Unknown request type: {request_type}")
        
        # Send success response
        response_data = {
            'Status': 'SUCCESS',
            'PhysicalResourceId': physical_resource_id,
            'StackId': event['StackId'],
            'RequestId': event['RequestId'],
            'LogicalResourceId': event['LogicalResourceId'],
            'Data': {'Message': f'VPC cleanup completed for {request_type}'}
        }
        
        if response_url:
            send_response(response_url, response_data)
        
        return response_data
        
    except Exception as e:
        logger.error(f"Error in handler: {str(e)}", exc_info=True)
        
        # Send failure response
        response_data = {
            'Status': 'FAILED',
            'PhysicalResourceId': physical_resource_id if 'physical_resource_id' in locals() else 'failed-resource',
            'StackId': event.get('StackId', ''),
            'RequestId': event.get('RequestId', ''),
            'LogicalResourceId': event.get('LogicalResourceId', ''),
            'Reason': str(e)
        }
        
        if response_url:
            send_response(response_url, response_data)
        
        return response_data

def send_response(response_url, response_data):
    try:
        http = urllib3.PoolManager()
        response = http.request('PUT', response_url, 
                              body=json.dumps(response_data).encode('utf-8'),
                              headers={'Content-Type': 'application/json'})
        logger.info(f"Response sent: {response.status}")
    except Exception as e:
        logger.error(f"Failed to send response: {str(e)}")

def cleanup_efs_and_security_groups(domain_name, vpc_id, stack_name):
    efs_client = boto3.client('efs')
    ec2_client = boto3.client('ec2')
    sagemaker_client = boto3.client('sagemaker')
    
    try:
        # First, discover the domain ID by listing domains and finding ours
        domain_id = None
        try:
            logger.info(f"Discovering Domain ID for domain name: {domain_name}")
            domains_response = sagemaker_client.list_domains()
            
            for domain in domains_response.get('Domains', []):
                if domain.get('DomainName') == domain_name:
                    domain_id = domain.get('DomainId')
                    logger.info(f"Found Domain ID: {domain_id} for domain name: {domain_name}")
                    break
            
            if not domain_id:
                logger.warning(f"Could not find Domain ID for domain name: {domain_name}")
                domain_id = "unknown"
        except Exception as e:
            logger.warning(f"Could not discover Domain ID: {str(e)}")
            domain_id = "unknown"
        
        # Step 1: Clean up EFS file systems
        logger.info(f"Searching for EFS file systems tagged with Domain ID {domain_id} in VPC {vpc_id}")
        response = efs_client.describe_file_systems()
        
        found_efs = False
        for fs in response['FileSystems']:
            fs_id = fs['FileSystemId']
            
            if is_domain_efs(fs, domain_id, vpc_id, efs_client):
                logger.info(f"Found SageMaker EFS for domain {domain_id}: {fs_id}")
                delete_efs_file_system(efs_client, fs_id)
                found_efs = True
        
        if not found_efs:
            logger.info(f"No EFS file systems found with Domain ID {domain_id} in VPC {vpc_id}")
        
        # Step 2: Clean up VPC endpoints (must happen before ENI cleanup)
        logger.info(f"Cleaning up VPC endpoints in VPC {vpc_id}")
        cleanup_vpc_endpoints(ec2_client, vpc_id)
        
        # Step 3: Clean up orphaned ENIs in the VPC
        logger.info(f"Cleaning up orphaned network interfaces in VPC {vpc_id}")
        cleanup_vpc_enis(ec2_client, vpc_id)
        
        # Step 4: Clean up security groups in the VPC (except default)
        # Retry multiple times because SGs may still be referenced by recently-deleted ENIs
        logger.info(f"Cleaning up security groups in VPC {vpc_id}")
        for sg_attempt in range(3):
            remaining = cleanup_vpc_security_groups(ec2_client, vpc_id)
            if remaining == 0:
                break
            logger.info(f"Security group cleanup pass {sg_attempt + 1}: {remaining} remaining, waiting 15s...")
            time.sleep(15)
                
    except Exception as e:
        logger.error(f"Error during cleanup: {str(e)}")
        raise

def is_domain_efs(fs, domain_id, vpc_id, efs_client):
    fs_id = fs['FileSystemId']
    
    try:
        # First check if EFS is in our VPC
        mt_response = efs_client.describe_mount_targets(FileSystemId=fs_id)
        
        in_target_vpc = False
        for mt in mt_response['MountTargets']:
            if mt.get('VpcId') == vpc_id:
                in_target_vpc = True
                break
        
        if not in_target_vpc:
            return False
            
        logger.info(f"EFS {fs_id} is in target VPC {vpc_id}")
        
        # Check for the specific SageMaker managed resource tag
        try:
            tags_response = efs_client.describe_tags(FileSystemId=fs_id)
            tags = {tag['Key']: tag['Value'] for tag in tags_response.get('Tags', [])}
            
            logger.info(f"EFS {fs_id} tags: {tags}")
            
            # Look for the ManagedByAmazonSageMakerResource tag
            managed_by_tag = tags.get('ManagedByAmazonSageMakerResource')
            if managed_by_tag:
                logger.info(f"EFS {fs_id} has ManagedByAmazonSageMakerResource tag: {managed_by_tag}")
                
                if domain_id != "unknown":
                    # Check if the tag value contains our specific domain ID
                    if domain_id in managed_by_tag:
                        logger.info(f"EFS {fs_id} is managed by SageMaker Domain {domain_id}")
                        return True
                    else:
                        logger.info(f"EFS {fs_id} is managed by different SageMaker resource: {managed_by_tag}")
                        return False
                else:
                    # Fallback: if we couldn't discover domain ID, match any SageMaker domain
                    if 'sagemaker' in managed_by_tag.lower() and 'domain' in managed_by_tag.lower():
                        logger.info(f"EFS {fs_id} is managed by a SageMaker Domain (fallback match)")
                        return True
                    else:
                        logger.info(f"EFS {fs_id} is managed by non-domain SageMaker resource: {managed_by_tag}")
                        return False
            else:
                logger.info(f"EFS {fs_id} does not have ManagedByAmazonSageMakerResource tag")
                return False
                        
        except Exception as e:
            logger.warning(f"Could not check tags for {fs_id}: {str(e)}")
            return False
                
    except Exception as e:
        logger.warning(f"Could not check mount targets for {fs_id}: {str(e)}")
        return False

def delete_efs_file_system(efs_client, fs_id):
    try:
        # First, delete all mount targets
        mt_response = efs_client.describe_mount_targets(FileSystemId=fs_id)
        
        for mt in mt_response['MountTargets']:
            mt_id = mt['MountTargetId']
            logger.info(f"Deleting mount target: {mt_id}")
            try:
                efs_client.delete_mount_target(MountTargetId=mt_id)
            except Exception as e:
                logger.warning(f"Failed to delete mount target {mt_id}: {str(e)}")
        
        # Wait for mount targets to be deleted
        if mt_response['MountTargets']:
            logger.info("Waiting for mount targets to be deleted...")
            max_wait = 300  # 5 minutes
            wait_time = 0
            while wait_time < max_wait:
                try:
                    remaining_mts = efs_client.describe_mount_targets(FileSystemId=fs_id)
                    if not remaining_mts['MountTargets']:
                        break
                    time.sleep(10)
                    wait_time += 10
                except Exception:
                    break  # Mount targets likely deleted
        
        # Delete the file system
        logger.info(f"Deleting EFS file system: {fs_id}")
        efs_client.delete_file_system(FileSystemId=fs_id)
        logger.info(f"Successfully deleted EFS file system: {fs_id}")
        
    except Exception as e:
        logger.error(f"Error deleting EFS {fs_id}: {str(e)}")
        # Don't raise - we want to continue cleanup even if one EFS fails

def cleanup_vpc_endpoints(ec2_client, vpc_id):
    """Delete all VPC endpoints in the VPC so their ENIs get released"""
    try:
        logger.info(f"Starting VPC endpoint cleanup for VPC {vpc_id}")
        
        response = ec2_client.describe_vpc_endpoints(
            Filters=[
                {'Name': 'vpc-id', 'Values': [vpc_id]}
            ]
        )
        
        endpoint_ids = [ep['VpcEndpointId'] for ep in response.get('VpcEndpoints', [])]
        
        if not endpoint_ids:
            logger.info("No VPC endpoints found to clean up")
            return
        
        logger.info(f"Found {len(endpoint_ids)} VPC endpoints to delete: {endpoint_ids}")
        
        # Delete all endpoints in one call (API supports batch)
        ec2_client.delete_vpc_endpoints(VpcEndpointIds=endpoint_ids)
        logger.info(f"Initiated deletion of {len(endpoint_ids)} VPC endpoints")
        
        # Wait for endpoint ENIs to be released
        logger.info("Waiting 45 seconds for VPC endpoint ENIs to be released...")
        time.sleep(45)
        
        logger.info("VPC endpoint cleanup completed")
        
    except Exception as e:
        logger.error(f"Error cleaning up VPC endpoints in VPC {vpc_id}: {str(e)}")
        # Don't raise - continue with other cleanup

def cleanup_vpc_enis(ec2_client, vpc_id):
    """Delete orphaned ENIs in the VPC that block subnet/VPC deletion"""
    try:
        logger.info(f"Starting ENI cleanup for VPC {vpc_id}")
        
        # Find all ENIs in the VPC that are 'available' (not attached) or attached by SageMaker/EFS
        eni_response = ec2_client.describe_network_interfaces(
            Filters=[
                {'Name': 'vpc-id', 'Values': [vpc_id]}
            ]
        )
        
        enis_to_delete = []
        for eni in eni_response['NetworkInterfaces']:
            eni_id = eni['NetworkInterfaceId']
            status = eni['Status']
            description = eni.get('Description', '')
            requester = eni.get('RequesterId', '')
            
            logger.info(f"Found ENI {eni_id}: status={status}, desc='{description}', requester='{requester}'")
            
            # Delete ENIs that are available (orphaned) or created by EFS/SageMaker
            if status == 'available':
                enis_to_delete.append((eni_id, status, description))
            elif 'efs' in description.lower() or 'sagemaker' in description.lower() or 'amazon-efs' in requester.lower():
                enis_to_delete.append((eni_id, status, description))
        
        logger.info(f"Found {len(enis_to_delete)} ENIs to clean up")
        
        for eni_id, status, description in enis_to_delete:
            try:
                # If ENI is attached, detach it first
                if status == 'in-use':
                    eni_detail = ec2_client.describe_network_interfaces(NetworkInterfaceIds=[eni_id])
                    attachment = eni_detail['NetworkInterfaces'][0].get('Attachment', {})
                    attachment_id = attachment.get('AttachmentId')
                    
                    if attachment_id:
                        logger.info(f"Detaching ENI {eni_id} (attachment: {attachment_id})")
                        ec2_client.detach_network_interface(
                            AttachmentId=attachment_id,
                            Force=True
                        )
                        # Wait for detachment
                        for _ in range(30):
                            time.sleep(5)
                            check = ec2_client.describe_network_interfaces(NetworkInterfaceIds=[eni_id])
                            if check['NetworkInterfaces'][0]['Status'] == 'available':
                                break
                
                logger.info(f"Deleting ENI {eni_id} (was: {description})")
                ec2_client.delete_network_interface(NetworkInterfaceId=eni_id)
                logger.info(f"Successfully deleted ENI {eni_id}")
                
            except Exception as e:
                logger.warning(f"Failed to delete ENI {eni_id}: {str(e)}")
        
        if not enis_to_delete:
            logger.info("No orphaned ENIs found to clean up")
            
    except Exception as e:
        logger.error(f"Error cleaning up ENIs in VPC {vpc_id}: {str(e)}")
        # Don't raise - continue with other cleanup

def cleanup_vpc_security_groups(ec2_client, vpc_id):
    """Delete all non-default security groups in the VPC. Returns count of remaining SGs."""
    try:
        logger.info(f"Starting security group cleanup for VPC {vpc_id}")
        
        # Get all security groups in the VPC
        sg_response = ec2_client.describe_security_groups(
            Filters=[
                {'Name': 'vpc-id', 'Values': [vpc_id]}
            ]
        )
        
        security_groups_to_delete = []
        
        for sg in sg_response['SecurityGroups']:
            sg_id = sg['GroupId']
            sg_name = sg['GroupName']
            
            # Skip the default security group
            if sg_name == 'default':
                logger.info(f"Skipping default security group: {sg_id}")
                continue
            
            security_groups_to_delete.append((sg_id, sg_name))
        
        logger.info(f"Found {len(security_groups_to_delete)} non-default security groups to delete")
        
        # Remove all security group rules first (to break circular dependencies)
        remove_security_group_rules(ec2_client, security_groups_to_delete)
        
        # Delete security groups (may need multiple passes due to dependencies)
        max_attempts = 5
        for attempt in range(max_attempts):
            if not security_groups_to_delete:
                break
                
            logger.info(f"Attempt {attempt + 1} to delete {len(security_groups_to_delete)} security groups")
            remaining_sgs = []
            
            for sg_id, sg_name in security_groups_to_delete:
                try:
                    logger.info(f"Deleting security group: {sg_id} ({sg_name})")
                    ec2_client.delete_security_group(GroupId=sg_id)
                    logger.info(f"Successfully deleted security group: {sg_id}")
                except Exception as e:
                    logger.warning(f"Failed to delete security group {sg_id} on attempt {attempt + 1}: {str(e)}")
                    if attempt < max_attempts - 1:  # Don't add to remaining on last attempt
                        remaining_sgs.append((sg_id, sg_name))
            
            security_groups_to_delete = remaining_sgs
            
            # Wait longer between attempts to allow dependencies to resolve
            if security_groups_to_delete and attempt < max_attempts - 1:
                wait_time = 15 + (attempt * 5)  # Progressive wait: 15s, 20s, 25s, 30s
                logger.info(f"Waiting {wait_time} seconds before next attempt...")
                time.sleep(wait_time)
        
        if security_groups_to_delete:
            logger.warning(f"Could not delete {len(security_groups_to_delete)} security groups after {max_attempts} attempts:")
            for sg_id, sg_name in security_groups_to_delete:
                logger.warning(f"  - {sg_id} ({sg_name})")
            return len(security_groups_to_delete)
        else:
            logger.info("All non-default security groups successfully deleted")
            return 0
        
    except Exception as e:
        logger.error(f"Error cleaning up security groups in VPC {vpc_id}: {str(e)}")
        return -1
        # Don't raise - continue with other cleanup

def remove_security_group_rules(ec2_client, security_groups):
    """Remove all ingress and egress rules from security groups to break circular dependencies"""
    try:
        logger.info("Removing security group rules to break circular dependencies")
        
        for sg_id, sg_name in security_groups:
            try:
                # Get current security group details
                sg_details = ec2_client.describe_security_groups(GroupIds=[sg_id])
                sg = sg_details['SecurityGroups'][0]
                
                # Remove ingress rules
                if sg.get('IpPermissions'):
                    logger.info(f"Removing {len(sg['IpPermissions'])} ingress rules from {sg_id}")
                    ec2_client.revoke_security_group_ingress(
                        GroupId=sg_id,
                        IpPermissions=sg['IpPermissions']
                    )
                
                # Remove egress rules (except default allow-all which can't be removed)
                egress_rules = [rule for rule in sg.get('IpPermissionsEgress', []) 
                              if not (len(rule.get('IpRanges', [])) == 1 and 
                                     rule['IpRanges'][0].get('CidrIp') == '0.0.0.0/0' and
                                     rule.get('IpProtocol') == '-1')]
                
                if egress_rules:
                    logger.info(f"Removing {len(egress_rules)} custom egress rules from {sg_id}")
                    ec2_client.revoke_security_group_egress(
                        GroupId=sg_id,
                        IpPermissions=egress_rules
                    )
                
            except Exception as e:
                logger.warning(f"Failed to remove rules from security group {sg_id}: {str(e)}")
        
    except Exception as e:
        logger.warning(f"Error removing security group rules: {str(e)}")
      `),
    });

    // Create custom resource provider
    const provider = new cr.Provider(this, "VpcCleanupProvider", {
      onEventHandler: cleanupFunction,
      logRetention: 14, // Keep logs for 14 days
    });

    // Create custom resource that triggers on stack deletion
    const cleanupResource = new cdk.CustomResource(this, "VpcCleanupResource", {
      serviceToken: provider.serviceToken,
      properties: {
        DomainName: "sagemaker-mlflow-domain", // Static domain name to find the domain
        VpcId: this.vpc.vpcId,
        StackName: this.stackName,
        // Add a timestamp to force updates
        Timestamp: Date.now().toString(),
      },
    });

    // Make cleanup resource depend on VPC components (so it gets created after them)
    // But it will execute its cleanup logic during stack deletion (before VPC deletion)
    cleanupResource.node.addDependency(this.vpc);
    cleanupResource.node.addDependency(this.sageMakerSecurityGroup);

    // Add dependencies to VPC endpoints
    Object.values(this.vpcEndpoints).forEach((endpoint) => {
      cleanupResource.node.addDependency(endpoint);
    });

    // Output log group for debugging
    new cdk.CfnOutput(this, "VpcCleanupLogGroupOutput", {
      value: logGroup.logGroupName,
      description:
        "CloudWatch Log Group for VPC cleanup function - check here for cleanup logs",
    });
  }
}
