# Copy frontend if not already present
if [ ! -d "/root/mlflow/frontend" ]; then
  cp -r /tmp/helpers/frontend /root/mlflow/frontend 2>/dev/null || echo "Frontend directory not found in helpers"
fi

############### Create Virtual ENV and install application specific packages #############
cd /root/mlflow/app
python3.13 -m venv .venv
source .venv/bin/activate
pip3 install -r requirements.txt

############ Start Flask based python app for MLflow passthrough requests #################
systemctl daemon-reload
systemctl start mlflowproxy
systemctl enable mlflowproxy