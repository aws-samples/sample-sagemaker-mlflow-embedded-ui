from flask import Flask, request, jsonify, Response, redirect, send_from_directory
import requests, logging, hashlib, json
import boto3
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.credentials import Credentials
from botocore.exceptions import NoCredentialsError, PartialCredentialsError
import os
from app.aws_utils import get_aws_credentials, add_sigv4_headers
from urllib.parse import urlencode, urlparse, parse_qsl, quote
from functools import wraps

app = Flask(__name__)

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

TRACKING_SERVER_ARN = os.environ.get('SM_MLFLOW_TRACKING_ARN')
AWS_REGION = os.environ.get('SM_MLFLOW_AWS_REGION', 'us-east-1')
MLFLOW_DOMAIN = f"mlflow.sagemaker.{AWS_REGION}.app.aws"
SAGEMAKER_MLFLOW_API_ENDPOINT = f"https://{MLFLOW_DOMAIN}"
EMPTY_SHA256_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41046496934072495991b7852b855"
DEFAULT_TIMEOUT = 30
REACT_BUILD_DIR = os.environ.get('REACT_BUILD_DIR', '/root/mlflow/frontend/build')

CONTENT_TYPE_MAP = {
    '.html': 'text/html',
    '.js': 'application/javascript',
    '.css': 'text/css',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.svg': 'image/svg+xml',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.json': 'application/json',
    '.map': 'application/json',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.ttf': 'font/ttf',
    '.eot': 'application/vnd.ms-fontobject',
    '.txt': 'text/plain',
}


def determine_content_type(path):
    """Returns MIME type for a path based on file extension, or None if no match."""
    for ext, mime_type in CONTENT_TYPE_MAP.items():
        if path.endswith(ext):
            return mime_type
    return None


def rewrite_urls(content, mlflow_domain):
    """Replaces absolute MLflow endpoint URLs with relative paths in HTML/JS content."""
    return content.replace(f"https://{mlflow_domain}/", "/")


def apply_iframe_headers(response):
    """Removes X-Frame-Options, adds CSP frame-ancestors and CORS headers."""
    if 'X-Frame-Options' in response.headers:
        del response.headers['X-Frame-Options']
    response.headers['Content-Security-Policy'] = "frame-ancestors 'self'"
    # nosemgrep: python-flask-misconfiguration-cors-wildcard-atomic
    # Justification: CORS wildcard is required for iframe embedding of MLflow UI.
    # Access control is enforced at the ALB and network layer (private subnet).
    response.headers['Access-Control-Allow-Origin'] = '*'
    response.headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'
    response.headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization'
    return response


def safe_request(func):
    @wraps(func)
    def wrapper(*args, **kwargs):
        url = kwargs.get('url') or args[0]
        parsed = urlparse(url)
        expected_host = f"mlflow.sagemaker.{AWS_REGION}.app.aws"

        if (parsed.netloc != expected_host or
            parsed.scheme != 'https'):
            raise ValueError("Invalid URL")

        return func(*args, **kwargs)
    return wrapper

@safe_request
def safe_get_request(url, **kwargs):
    # nosemgrep: use-raise-for-status, python-lang-ssrf-requests-taint, python-lang-misconfiguration-without-timeout-atomic
    # Justification: SSRF mitigated by @safe_request decorator which validates URL against
    # allowlisted SageMaker MLflow domain (mlflow.sagemaker.<region>.app.aws) only.
    # Timeout is always passed by callers via DEFAULT_TIMEOUT=30s.
    response = requests.get(url, **kwargs)  # nosec B113
    return response

@safe_request
def safe_post_request(url, **kwargs):
    # nosemgrep: use-raise-for-status, python-lang-ssrf-requests-taint, python-lang-misconfiguration-without-timeout-atomic
    # Justification: SSRF mitigated by @safe_request decorator which validates URL against
    # allowlisted SageMaker MLflow domain (mlflow.sagemaker.<region>.app.aws) only.
    # Timeout is always passed by callers via DEFAULT_TIMEOUT=30s.
    response = requests.post(url, **kwargs)  # nosec B113
    return response


@app.route('/health')
def health_check():
    """Returns {"status": "healthy"} with 200. No SigV4 signing required."""
    return jsonify({"status": "healthy"}), 200


@app.route('/app')
@app.route('/app/<path:path>')
def serve_react_app(path=''):
    """Serves React build files; falls back to index.html for SPA routing."""
    if not os.path.isdir(REACT_BUILD_DIR):
        return jsonify({"error": "Frontend not available"}), 500

    if path and os.path.isfile(os.path.join(REACT_BUILD_DIR, path)):
        content_type = determine_content_type(path)
        # nosemgrep: python-lang-pathtraversal-file-low-taint
        # Justification: Flask's send_from_directory() prevents path traversal by design —
        # it rejects paths containing ".." and confines serving to REACT_BUILD_DIR only.
        response = send_from_directory(REACT_BUILD_DIR, path)
        if content_type:
            response.headers['Content-Type'] = content_type
        return response

    return send_from_directory(REACT_BUILD_DIR, 'index.html')


@app.route('/', methods=['GET'])
def root_redirect():
    """Redirects root / to the React dashboard at /app."""
    return redirect('/app')


def _proxy_to_mlflow(path):
    """Shared helper: signs request with SigV4 and proxies to SageMaker MLflow."""
    try:
        api_endpoint = f"{SAGEMAKER_MLFLOW_API_ENDPOINT}/{path}"
        raw_query = request.query_string.decode("utf-8")
        method = request.method
        headers = {}
        headers["x-sm-mlflow-app-arn"] = TRACKING_SERVER_ARN

        if method == 'GET':
            headers["X-Amz-Content-SHA256"] = EMPTY_SHA256_HASH
            request_body = None
            if raw_query:
                parsed_qs = parse_qsl(raw_query, keep_blank_values=True)
                canonical_qs = urlencode(parsed_qs, quote_via=quote)
                api_endpoint = f"{api_endpoint}?{canonical_qs}"
            aws_request = add_sigv4_headers(method, api_endpoint, request_body, headers)

            upstream_response = safe_get_request(
                api_endpoint,
                headers=dict(aws_request.headers),
                timeout=DEFAULT_TIMEOUT,
                stream=True
            )

            content_type = determine_content_type(path)
            response_body = upstream_response.content

            if content_type == 'text/html' or (
                not content_type and 'text/html' in upstream_response.headers.get('Content-Type', '')
            ):
                response_body = rewrite_urls(
                    response_body.decode('utf-8', errors='replace'), MLFLOW_DOMAIN
                ).encode('utf-8')

            flask_response = Response(
                response_body,
                status=upstream_response.status_code,
                headers=dict(upstream_response.headers)
            )

            # Remove encoding headers — requests library already decompressed
            for h in ['Content-Encoding', 'Transfer-Encoding', 'Content-Length']:
                if h in flask_response.headers:
                    del flask_response.headers[h]

            if content_type:
                flask_response.headers['Content-Type'] = content_type

            location = flask_response.headers.get('Location', '')
            if location.startswith(f"https://{MLFLOW_DOMAIN}/"):
                flask_response.headers['Location'] = location.replace(
                    f"https://{MLFLOW_DOMAIN}", ""
                )

            flask_response = apply_iframe_headers(flask_response)
            return flask_response

        elif method == 'POST':
            request_body = request.get_data()
            content_type = request.headers.get('Content-Type', 'application/json')
            headers["Content-Type"] = content_type
            body_bytes = request_body if isinstance(request_body, bytes) else request_body.encode('utf-8')
            headers["X-Amz-Content-SHA256"] = hashlib.sha256(body_bytes).hexdigest()
            aws_request = add_sigv4_headers(method, api_endpoint, request_body, headers)

            upstream_response = safe_post_request(
                api_endpoint,
                data=request_body,
                headers=dict(aws_request.headers),
                timeout=DEFAULT_TIMEOUT
            )

            flask_response = Response(
                upstream_response.content,
                status=upstream_response.status_code,
                headers=dict(upstream_response.headers)
            )

            # Remove encoding headers — requests library already decompressed
            for h in ['Content-Encoding', 'Transfer-Encoding', 'Content-Length']:
                if h in flask_response.headers:
                    del flask_response.headers[h]

            flask_response = apply_iframe_headers(flask_response)
            return flask_response

        else:
            return jsonify({'error': f'Method {method} not implemented'}), 405

    except (NoCredentialsError, PartialCredentialsError) as e:
        logger.error(f"AWS credentials error: {e}")
        return jsonify({'error': 'AWS credentials error'}), 403

    except Exception as e:
        logger.error(f"Internal error: {e}")
        return jsonify({'error': 'Internal server error'}), 500


@app.route('/mlflow-ui/', defaults={'path': ''}, methods=['GET', 'POST'])
@app.route('/mlflow-ui/<path:path>', methods=['GET', 'POST'])
def mlflow_ui_proxy(path):
    """Proxies to MLflow root, stripping the /mlflow-ui/ prefix. Used by iframe."""
    return _proxy_to_mlflow(path)


@app.route('/<path:path>', methods=['GET', 'POST'])
def mlflow_proxy(path):
    """Catch-all proxy for MLflow API calls (e.g. /api/2.0/mlflow/...)."""
    return _proxy_to_mlflow(path)

if __name__ == '__main__':
    app.run(
         host=os.getenv('FLASK_HOST', '127.0.0.1'),
         port=int(os.getenv('FLASK_PORT', 5000))
    )