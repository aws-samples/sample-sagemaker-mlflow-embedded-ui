from flask import jsonify
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.credentials import Credentials
import os, boto3, logging

logger = logging.getLogger(__name__)

def assume_role(role_arn, session_name):
    """
    Assume an IAM role using AWS STS.

    Args:
        role_arn (str): The ARN of the role to assume
        session_name (str): Name for the role session

    Returns:
        dict: The temporary credentials
    """
    sts_client = boto3.client('sts')
    response = sts_client.assume_role(
        RoleArn=role_arn,
        RoleSessionName=session_name,
        DurationSeconds=900
    )
    return response['Credentials']

def get_aws_credentials():
    """
    Assume IAM role and return credentials dict or None.

    Returns:
        dict: AWS credentials if successful, None otherwise
    """
    role_arn = os.environ.get('SM_MLFLOW_ROLE_ARN')
    session_name = os.environ.get('SM_MLFLOW_SESSION_NAME', 'BOTO3_MLFLOW_SESSION')

    if not role_arn:
        logger.error("SM_MLFLOW_ROLE_ARN environment variable not set.")
        return None

    return assume_role(role_arn, session_name)

def add_sigv4_headers(method, url, request_body, headers):
    AWS_REGION = os.environ.get('SM_MLFLOW_AWS_REGION', 'us-east-1')
    creds_dict = get_aws_credentials()
    if not creds_dict:
        logger.error('Failed to assume IAM role')
        return jsonify({'error': 'Internal server error'}), 500
    credentials = Credentials(
        creds_dict['AccessKeyId'],
        creds_dict['SecretAccessKey'],
        creds_dict.get('SessionToken')
    )

    sigv4_auth = SigV4Auth(credentials, "sagemaker", AWS_REGION)
    aws_request = AWSRequest(
        method=method,
        url=url,
        data=request_body,
        headers=headers
    )
    sigv4_auth.add_auth(aws_request)
    return aws_request