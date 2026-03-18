import React from 'react';
import './App.css';

function App() {
  return (
    <div className="app">
      <header className="app-header">
        <h1>MLflow Dashboard</h1>
      </header>
      <iframe
        src="/mlflow-ui/"
        title="MLflow UI"
        className="mlflow-iframe"
      />
    </div>
  );
}

export default App;
