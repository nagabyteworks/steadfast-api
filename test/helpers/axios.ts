import axiosClient from "axios";

type MockAxiosClient = {
  post: (...args: any[]) => Promise<any>;
};

const axios: MockAxiosClient = axiosClient;

export default axios;
