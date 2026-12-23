import express, { Application, Request, Response, NextFunction } from 'express';
import cors, { CorsOptions } from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import compression from 'compression';
import { ApiError } from './utils/apiError';
import routes from './routes';
import { setupSwagger } from './docs/swagger';
import { publicReadCacheMiddleware } from './middlewares/publicReadCache';

const app: Application = express();

// Build allowed origins list + auto-include both www and non-www variants
const rawOrigins = (process.env.CORS_ORIGIN || '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/$/, ''))
    .filter(Boolean);

const allowedOrigins = new Set<string>();
for (const origin of rawOrigins) {
    allowedOrigins.add(origin);
    if (origin.startsWith('https://www.')) {
        allowedOrigins.add(origin.replace('https://www.', 'https://'));
    } else if (origin.startsWith('https://')) {
        allowedOrigins.add(origin.replace('https://', 'https://www.'));
    }
}

const corsOptions: CorsOptions = {
    origin: (origin, callback) => {
        // Allow server-to-server, health checks, Postman, mobile apps
        if (!origin) {
            return callback(null, true);
        }

        const cleanOrigin = origin.replace(/\/$/, '');
        if (allowedOrigins.has(cleanOrigin)) {
            return callback(null, true);
        }

        return callback(new ApiError(403, `CORS blocked: Origin ${origin} is not allowed`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Cache-Control', 'Pragma', 'Expires', 'X-Requested-With'],
};

app.use(helmet());
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(compression());

if (process.env.NODE_ENV === 'development') {
    app.use(morgan('dev'));
}

app.get('/', (req: Request, res: Response) => {
    res.status(200).json({ status: 'OK', message: 'Oshud Wala API is running Soumya and Ayan' });
});

// Setup Swagger UI
setupSwagger(app);

app.get('/health', (req: Request, res: Response) => {
    res.status(200).json({ status: 'OK', message: 'Oshud Wala API is running' });
});

app.use('/api/v1', publicReadCacheMiddleware, routes);

app.use((req: Request, res: Response, next: NextFunction) => {
    next(new ApiError(404, "Route not found"));
});

app.use((err: any, req: Request, res: Response, next: NextFunction) => {
    let error = err;
    if (!(error instanceof ApiError)) {
        const statusCode = error.statusCode || 500;
        const message = error.message || "Internal Server Error";
        error = new ApiError(statusCode, message, error?.errors || [], err.stack);
    }
    res.status(error.statusCode).json({
        success: error.success,
        message: error.message,
        errors: error.errors,
        ...(process.env.NODE_ENV === 'development' ? { stack: error.stack } : {})
    });
});

export default app;