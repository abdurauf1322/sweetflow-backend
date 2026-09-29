const express = require('express');
const router = express.Router();
const prisma = require('../utils/prisma');
const catchAsync = require('../utils/catchAsync');

router.get('/', catchAsync(async (req, res, next) => {
  const { period } = req.query;
  
  let where = {};
  
  if (period) {
    const now = new Date();
    let startDate = new Date();
    let endDate = new Date();

    if (period === 'today') {
      startDate.setHours(0, 0, 0, 0);
      endDate.setHours(23, 59, 59, 999);
      where.createdAt = {
        gte: startDate,
        lte: endDate,
      };
    } else if (period === 'yesterday') {
      startDate.setDate(startDate.getDate() - 1);
      startDate.setHours(0, 0, 0, 0);
      endDate.setDate(endDate.getDate() - 1);
      endDate.setHours(23, 59, 59, 999);
      where.createdAt = {
        gte: startDate,
        lte: endDate,
      };
    } else if (period === 'weekly') {
      startDate.setDate(startDate.getDate() - 7);
      startDate.setHours(0, 0, 0, 0);
      endDate.setHours(23, 59, 59, 999);
      where.createdAt = {
        gte: startDate,
        lte: endDate,
      };
    } else if (period === 'monthly') {
      startDate.setDate(1);
      startDate.setHours(0, 0, 0, 0);
      endDate = new Date(startDate.getFullYear(), startDate.getMonth() + 1, 0);
      endDate.setHours(23, 59, 59, 999);
      where.createdAt = {
        gte: startDate,
        lte: endDate,
      };
    } else if (period === 'yearly') {
      startDate.setMonth(0, 1);
      startDate.setHours(0, 0, 0, 0);
      endDate.setMonth(11, 31);
      endDate.setHours(23, 59, 59, 999);
      where.createdAt = {
        gte: startDate,
        lte: endDate,
      };
    } else if (period === 'all') {
      // Do not set where.createdAt to return all records
    } else if (period.match(/^\d{4}-\d{2}-\d{2}$/)) {
      startDate = new Date(period);
      startDate.setHours(0, 0, 0, 0);
      endDate = new Date(period);
      endDate.setHours(23, 59, 59, 999);
      where.createdAt = {
        gte: startDate,
        lte: endDate,
      };
    } else if (period.match(/^\d{4}-\d{2}$/)) {
      const [year, month] = period.split('-');
      startDate = new Date(year, month - 1, 1);
      startDate.setHours(0, 0, 0, 0);
      endDate = new Date(year, month, 0);
      endDate.setHours(23, 59, 59, 999);
      where.createdAt = {
        gte: startDate,
        lte: endDate,
      };
    }
  }
  
  const { type } = req.query;
  if (type === 'debt') {
    where.paymentType = 'DEBT';
    where.isPaid = false;
  }

  const purchases = await prisma.purchaseHistory.findMany({
    where,
    include: {
      product: true,
    },
    orderBy: {
      createdAt: 'desc',
    },
  });

  const cleanName = (name) => {
    if (!name) return 'Noma\'lum';
    if (name.includes('_deleted_')) return name.split('_deleted_')[0];
    return name;
  };

  purchases.forEach(p => {
    if (p.product && p.product.name) {
      p.product.name = cleanName(p.product.name);
    }
  });

  res.status(200).json({
    status: 'success',
    data: {
      purchases,
    },
  });
}));

module.exports = router;
