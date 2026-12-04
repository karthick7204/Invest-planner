import express from 'express'
import { router } from './routes/login.js';
import { expenserouter } from './routes/expenseroute.js';
import {investRouter} from './routes/investRoute.js'
import { requestHandler } from './middleware/app.js';
import bodyParser from 'body-parser';
import  dotenv  from 'dotenv';
import mongoose from 'mongoose';
import { savingsroute } from './routes/savingsroute.js';
import {stocksRouter } from './routes/stocksRoute.js';
import { dailyExpenseRouter } from './routes/dailyExpenseRoute.js';
import { budgetRouter } from './routes/budgetRoute.js';
import aiRouter from './routes/aiRoutes.js';
import cors from "cors";
import { getRedisClient, closeRedis } from './config/redisClient.js';

const app = express();
app.use(bodyParser.json())
dotenv.config()
getRedisClient();
const port = process.env.PORT || 3000
const MONGOURL : string   = process.env.MONGO_URL || " "
app.use(cors());
app.use(requestHandler)

app.use('/api',router) 
app.use('/expense',expenserouter) 
app.use('/invest',investRouter)
app.use('/target',savingsroute)
app.use('/stocks',stocksRouter)
app.use('/dailyexpense', dailyExpenseRouter)
app.use('/budget', budgetRouter)
app.use('/ai', aiRouter)
app.use('/api/ai', aiRouter)

mongoose.connect(MONGOURL, {
}).then(()=>{
    console.log("✅ MongoDB Atlas Connected Successfully")
}).catch((error)=>{
    console.error("❌MongoDB Connection Error:", error.message)
})

mongoose.connection.on('error', err => {
    console.error('Mongoose heart-beat error:', err);
});

mongoose.connection.on('disconnected', () => {
    console.log('Mongoose disconnected');
});

const server = app.listen(port,()=>{
    console.log(`this is the port that is listening ${port}`)
})

const gracefulShutdown = async (signal: string) => {
    console.log(`Received ${signal}. Closing server and Redis connection...`);
    await closeRedis();
    server.close(() => process.exit(0));
};

process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));