require("dotenv").config({
  path: "../.env",
});

const app = require("./app");
const connectDB = require("./config/db");

const PORT = 5000;

connectDB();

app.listen(PORT,()=>{
    console.log("server is listening on port 5000");
})