import net from "node:net";

const pythonServerPort = 5000;

function createPythonBrokerClient(internalToken: string) {
  return function sendToPythonServer(message: Record<string, unknown>) {
    return new Promise<unknown>((resolve, reject) => {
      const client = new net.Socket();
      let response = "";
      client.setTimeout(5000, () => client.destroy(new Error("Broker selector timed out")));
      client.connect(pythonServerPort, "127.0.0.1", () => {
        client.write(`${JSON.stringify({ ...message, token: internalToken })}\n`);
      });

      client.on("data", (data) => {
        response += data.toString();
      });

      client.on("end", () => {
        try {
          const result = JSON.parse(response);
          if (result.status !== "success") {
            reject(new Error("Broker selector rejected the request"));
          } else {
            resolve(result);
          }
        } catch {
          reject(new Error("Invalid response from broker selector"));
        }
      });

      client.on("close", () => {
        console.log("Connection closed");
      });

      client.on("error", (error) => {
        console.error("Connection error:", error);
        reject(error);
      });
    });
  };
}

export { createPythonBrokerClient };
